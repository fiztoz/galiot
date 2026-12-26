import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { handleAppRequest } from './api';
import type { AppApiOptions } from './apiContext';
import { injectMetricsNotice, METRICS_PORT_ENV, metricsPortFromEnv, metricsResponse, ServerMetrics } from './metrics';
import { METRICS_META_NAME } from './protocol';
import { SessionRateLimiter } from './rateLimit';
import { SessionStore, type SessionMaterial } from './sessions';
import type { ProxyAddress } from './target';

const ORIGIN = 'http://127.0.0.1';
const LOOKUP = async () => [{ address: '93.184.216.34', family: 4 }] as ProxyAddress[];
const MATERIAL: SessionMaterial = {
  endpoint: 'https://s3.example.com',
  region: 'us-east-1',
  bucket: 'archive',
  pathStyle: true,
  headers: {},
  accessKeyId: 'AKIAFIXTURE',
  secretAccessKey: 'secret-fixture',
};

type Forward = NonNullable<AppApiOptions['forward']>;

/** One server with a stubbed S3, driven through the same entry point as the app. */
function server(answer: (request: Request) => Response | Promise<Response>, metrics?: ServerMetrics) {
  const forward: Forward = async (_url, _addresses, request) => {
    if (request.body) await request.arrayBuffer();
    return answer(request);
  };
  const options: AppApiOptions = { expectedToken: null, sessions: new SessionStore(), lookup: LOOKUP, forward, metrics };
  const send = (path: string, init?: RequestInit) => handleAppRequest(new Request(ORIGIN + path, init), options);
  const post = async (path: string, body: unknown) => {
    const response = await send(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    return { status: response.status, body: await response.json() as { result: Record<string, string> } };
  };
  const open = async () => (await post('/api/s3/sessions', MATERIAL)).body.result.sessionId!;
  return { options, send, post, open };
}

function bytesOf(metrics: ServerMetrics): Record<string, number> {
  const text = metrics.render(new SessionStore());
  return Object.fromEntries([...text.matchAll(/^galiot_object_bytes_total\{direction="(\w+)",via="(\w+)"\} (\d+)$/gm)]
    .map(([, direction, via, count]) => [`${direction} ${via}`, Number(count)]));
}

const NONE = { 'download app': 0, 'download link': 0, 'upload app': 0, 'upload link': 0 };
const put = (body: string): RequestInit => ({ method: 'PUT', headers: { 'content-length': String(body.length) }, body });

describe('metricsPortFromEnv', () => {
  test('metrics are off unless a port is set', () => {
    expect(metricsPortFromEnv({}, 8788)).toBeNull();
    expect(metricsPortFromEnv({ [METRICS_PORT_ENV]: ' ' }, 8788)).toBeNull();
    expect(metricsPortFromEnv({ [METRICS_PORT_ENV]: ' 9464 ' }, 8788)).toBe(9464);
  });

  test('a value that is not a port refuses to start', () => {
    for (const value of ['0', '65536', '-1', '94.64', '1e3', '0x10', 'on', 'true', '9464/metrics']) {
      expect(() => metricsPortFromEnv({ [METRICS_PORT_ENV]: value }, 8788)).toThrow(/GALIOT_METRICS_PORT must be a port/);
    }
  });

  test('the app\'s own port refuses to start', () => {
    expect(() => metricsPortFromEnv({ [METRICS_PORT_ENV]: '8788' }, 8788)).toThrow(/must differ/);
  });
});

describe('byte counting', () => {
  test('full and partial downloads count what was sent; HEAD counts nothing', async () => {
    const metrics = new ServerMetrics();
    const { open, send } = server(request => request.headers.get('range')
      ? new Response('part', { status: 206, headers: { 'content-range': 'bytes 0-3/10', 'content-length': '4' } })
      : new Response(request.method === 'HEAD' ? null : '0123456789', { headers: { 'content-length': '10' } }), metrics);
    const path = `/api/s3/sessions/${await open()}/object?key=a.bin`;

    const full = await send(path);
    expect(full.headers.get('content-length')).toBe('10');
    expect(await full.text()).toBe('0123456789');
    expect(bytesOf(metrics)).toEqual({ ...NONE, 'download app': 10 });

    const partial = await send(path, { headers: { range: 'bytes=0-3' } });
    expect(partial.status).toBe(206);
    expect(await partial.text()).toBe('part');
    expect(bytesOf(metrics)).toEqual({ ...NONE, 'download app': 14 });

    await send(path, { method: 'HEAD' });
    expect(bytesOf(metrics)).toEqual({ ...NONE, 'download app': 14 });
  });

  test('a cancelled download counts only the part that was read, and stops S3', async () => {
    const metrics = new ServerMetrics();
    let cancelled = false;
    const { open, send } = server(() => new Response(new ReadableStream<Uint8Array>({
      pull(controller) { controller.enqueue(new Uint8Array(100)); },
      cancel() { cancelled = true; },
    })), metrics);
    const reader = (await send(`/api/s3/sessions/${await open()}/object?key=big.bin`)).body!.getReader();
    await reader.read();
    await reader.read();
    await reader.cancel();
    expect(cancelled).toBe(true);
    expect(bytesOf(metrics)).toEqual({ ...NONE, 'download app': 200 });
  });

  test('uploads and parts count once S3 accepts them', async () => {
    const metrics = new ServerMetrics();
    const { open, send } = server(() => new Response(null, { headers: { etag: '"e"' } }), metrics);
    const session = `/api/s3/sessions/${await open()}`;
    expect((await send(`${session}/object?key=a.bin`, put('12345'))).status).toBe(200);
    expect((await send(`${session}/part?key=a.bin&uploadId=u&partNumber=1`, put('1234567'))).status).toBe(200);
    expect(bytesOf(metrics)).toEqual({ ...NONE, 'upload app': 12 });
  });

  test('previews count as the app; share and upload links count as links', async () => {
    const metrics = new ServerMetrics();
    const { open, post, send } = server(request => request.method === 'PUT' ? new Response(null) : new Response('0123456789'), metrics);
    const call = `/api/s3/sessions/${await open()}/call`;
    const link = async (body: unknown) => (await post(call, body)).body.result.url!;

    await (await send(await link({ op: 'media', key: 'a.png' }))).text();
    expect(bytesOf(metrics)).toEqual({ ...NONE, 'download app': 10 });
    await (await send(await link({ op: 'share', key: 'a.bin', expiresIn: 3600 }))).text();
    expect(bytesOf(metrics)).toEqual({ ...NONE, 'download app': 10, 'download link': 10 });
    const upload = await link({ op: 'shareWrite', key: 'in/a.bin', expiresIn: 3600, maxBytes: 16 });
    expect((await send(upload, put('x'.repeat(17)))).status).toBe(413);
    expect((await send(upload, put('123'))).status).toBe(200);
    expect(bytesOf(metrics)).toEqual({ ...NONE, 'download app': 10, 'download link': 10, 'upload link': 3 });
  });

  test('refusals, unreachable storage, listings and new folders count nothing', async () => {
    const metrics = new ServerMetrics();
    let answer: () => Response = () => new Response('<Error><Code>AccessDenied</Code></Error>', { status: 403 });
    const { open, post, send } = server(() => answer(), metrics);
    const session = `/api/s3/sessions/${await open()}`;
    const share = (await post(`${session}/call`, { op: 'share', key: 'a.bin', expiresIn: 3600 })).body.result.url!;
    const upload = (await post(`${session}/call`, { op: 'shareWrite', key: 'a.bin', expiresIn: 3600 })).body.result.url!;
    const all = async () => {
      for (const [path, init] of [
        [`${session}/object?key=a.bin`],
        [`${session}/object?key=a.bin`, put('12345')],
        [`${session}/part?key=a.bin&uploadId=u&partNumber=1`, put('12345')],
        [share],
      ] as [string, RequestInit?][]) await (await send(path, init)).text();
    };
    await all();
    await (await send(upload, put('12345'))).text();
    answer = () => { throw new Error('connect ECONNREFUSED'); };
    await all();
    answer = () => new Response('<ListBucketResult><IsTruncated>false</IsTruncated></ListBucketResult>');
    await post(`${session}/call`, { op: 'list' });
    answer = () => new Response('<CopyObjectResult><ETag>"e"</ETag></CopyObjectResult>');
    await post(`${session}/call`, { op: 'createFolder', key: 'new/' });
    expect(bytesOf(metrics)).toEqual(NONE);
  });

  test('with metrics off the S3 body is relayed as it is', async () => {
    const { open, send } = server(() => new Response('0123456789'));
    const response = await send(`/api/s3/sessions/${await open()}/object?key=a.bin`);
    expect(await response.text()).toBe('0123456789');
  });
});

describe('session counting', () => {
  test('active sessions follow opening, closing and expiry; opened only grows', () => {
    let now = 1_000_000;
    const sessions = new SessionStore(() => now);
    const first = sessions.create(MATERIAL);
    sessions.create(MATERIAL);
    expect(sessions.activeCount()).toBe(2);
    sessions.destroy(first);
    expect(sessions.activeCount()).toBe(1);
    now += 15 * 60 * 1000 - 1;
    expect(sessions.activeCount()).toBe(1);
    now += 1;
    expect(sessions.activeCount()).toBe(0);
  });

  test('a session counts as opened only when it was created', async () => {
    const metrics = new ServerMetrics();
    const { options, open, post } = server(() => new Response(null), metrics);
    options.sessionRateLimiter = new SessionRateLimiter(2);
    await open();
    await open();
    expect((await post('/api/s3/sessions', MATERIAL)).status).toBe(429);
    expect((await post('/api/s3/sessions', { ...MATERIAL, bucket: '' })).status).toBe(400);
    expect(metrics.render(options.sessions!)).toContain('\ngaliot_active_sessions 2\n');
    expect(metrics.render(options.sessions!)).toContain('\ngaliot_sessions_opened_total 2\n');
    expect(metrics.render(options.sessions!)).toContain('\ngaliot_active_sessions_limit 200\n');
  });
});

describe('the metrics answer', () => {
  test('holds exactly the seven documented series and nothing about who or what', async () => {
    const metrics = new ServerMetrics();
    const { options, open, post, send } = server(() => new Response('0123456789'), metrics);
    const session = await open();
    await (await send(`/api/s3/sessions/${session}/object?key=payroll.xlsx`)).text();
    const share = (await post(`/api/s3/sessions/${session}/call`, { op: 'share', key: 'payroll.xlsx', expiresIn: 3600 })).body.result.url!;
    await (await send(share)).text();

    const text = await metricsResponse(new Request(`${ORIGIN}/metrics`), metrics, options.sessions!).text();
    expect(text.split('\n').filter(line => line && !line.startsWith('#'))).toEqual([
      'galiot_active_sessions 1',
      'galiot_active_sessions_limit 200',
      'galiot_sessions_opened_total 1',
      'galiot_object_bytes_total{direction="download",via="app"} 10',
      'galiot_object_bytes_total{direction="download",via="link"} 10',
      'galiot_object_bytes_total{direction="upload",via="app"} 0',
      'galiot_object_bytes_total{direction="upload",via="link"} 0',
    ]);
    for (const secret of ['payroll', 's3.example.com', 'archive', 'AKIAFIXTURE', 'secret-fixture', 'us-east-1', session, share.split('/').pop()!]) {
      expect(text).not.toContain(secret);
    }
  });

  test('only GET and HEAD /metrics are answered', async () => {
    const ask = (path: string, method = 'GET') =>
      metricsResponse(new Request(ORIGIN + path, { method }), new ServerMetrics(), new SessionStore());
    expect(ask('/metrics').headers.get('content-type')).toBe('text/plain; version=0.0.4; charset=utf-8');
    expect(ask('/metrics').headers.get('cache-control')).toBe('no-store');
    expect(await ask('/metrics', 'HEAD').text()).toBe('');
    expect(ask('/metrics', 'POST').status).toBe(405);
    for (const path of ['/', '/metrics/', '/api/health', '/api/s3/sessions', '/index.html']) expect(ask(path).status).toBe(404);
  });
});

test('the notice tag goes into the real shell without a script', () => {
  const shell = readFileSync(join(import.meta.dir, '../../index.html'), 'utf8');
  const html = injectMetricsNotice(shell);
  expect(html.replace(`  <meta name="${METRICS_META_NAME}" content="on" />\n  `, '')).toBe(shell);
});

test('the shipped Grafana dashboard asks only for metrics this server offers', () => {
  const dashboard = JSON.parse(readFileSync(join(import.meta.dir, '../../deploy/grafana/galiot.json'), 'utf8')) as {
    panels: { title: string; targets: { expr: string }[] }[];
  };
  const offered = new Set([...new ServerMetrics().render(new SessionStore()).matchAll(/^galiot_\w+/gm)].map(([name]) => name));
  const asked = new Set(dashboard.panels.flatMap(panel => panel.targets.flatMap(target => target.expr.match(/galiot_\w+/g) ?? [])));
  expect(dashboard.panels).toHaveLength(7);
  expect([...asked].sort()).toEqual([...offered].sort());
});
