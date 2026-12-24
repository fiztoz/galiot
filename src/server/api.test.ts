import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { handleAppRequest } from './api';
import { LinkStore, MemoryLinkBackend, RedisLinkBackend } from './links';
import { FakeRedis } from './redis.fixture';
import { SessionRateLimiter } from './rateLimit';
import { SessionStore } from './sessions';
import { publicOrigins } from './proxy';
import {
  proxyTargetPolicyFromEnv,
  S3_PRIVATE_ORIGINS_ENV,
  type ProxyAddress,
} from './target';

const GATE = 'alpha-gate';
/** Shared by every replica in the cross-replica tests. */
const LINK_KEY = 'pod-link-key-for-tests-0123456789abcdef';

function sessionBody(extra: Record<string, unknown> = {}) {
  return JSON.stringify({
    endpoint: 'https://s3.example.com',
    region: 'us-east-1',
    bucket: 'archive',
    pathStyle: true,
    accessKeyId: 'AKIA',
    secretAccessKey: 'secret',
    ...extra,
  });
}

async function open(options: Parameters<typeof handleAppRequest>[1], body = sessionBody()) {
  return handleAppRequest(new Request('http://127.0.0.1/api/s3/sessions', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-galiot-access-token': GATE },
    body,
  }), options);
}

interface ScriptedResponse {
  status?: number;
  body?: string;
  headers?: Record<string, string>;
}

/** Records every upstream call and answers from a fixed script, in order. */
function scripted(responses: ScriptedResponse[]) {
  const calls: { method: string; url: string; headers: Record<string, string> }[] = [];
  const forward = async (
    url: URL,
    _addresses: readonly ProxyAddress[],
    request: Request,
    headers: Headers,
  ): Promise<Response> => {
    calls.push({ method: request.method, url: url.toString(), headers: Object.fromEntries(headers) });
    const next = responses.shift() ?? { status: 200, body: '' };
    return new Response(next.body ?? '', { status: next.status ?? 200, headers: next.headers });
  };
  return { calls, forward };
}

/**
 * Records every upstream call and answers by `METHOD /path`, whatever order requests
 * arrive in. For operations that run several requests at once, where a FIFO script
 * would hand replies to the wrong request. An unmatched request gets a 501.
 */
function routed(routes: Record<string, ScriptedResponse>) {
  const calls: { method: string; path: string; headers: Record<string, string> }[] = [];
  const forward = async (
    url: URL,
    _addresses: readonly ProxyAddress[],
    request: Request,
    headers: Headers,
  ): Promise<Response> => {
    calls.push({ method: request.method, path: url.pathname, headers: Object.fromEntries(headers) });
    const route = routes[`${request.method} ${url.pathname}`];
    if (!route) return new Response('unrouted', { status: 501 });
    return new Response(route.body ?? '', { status: route.status ?? 200, headers: route.headers });
  };
  return { calls, forward };
}

function callRequest(sessionId: string, body: Record<string, unknown>): Request {
  return new Request(`http://127.0.0.1/api/s3/sessions/${sessionId}/call`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-galiot-access-token': GATE },
    body: JSON.stringify(body),
  });
}

const LOOKUP = async () => [{ address: '93.184.216.34', family: 4 }] as ProxyAddress[];

describe('browser control and share boundaries', () => {
  test('gate-free controls accept local clients and reject foreign origins, hosts and plain-text requests', async () => {
    const options = { expectedToken: null, sessions: new SessionStore(), lookup: LOOKUP, listenerPort: 8788 };
    const submit = (host: string, origin: string, type = 'application/json') => handleAppRequest(
      new Request(`http://${host}/api/s3/sessions`, {
        method: 'POST', headers: { origin, 'content-type': type }, body: sessionBody(),
      }), options,
    );
    expect((await submit('localhost:8788', 'http://localhost:8788')).status).toBe(200);
    expect((await submit('localhost:8788', 'https://example.com')).status).toBe(403);
    expect((await submit('example.com:8788', 'http://example.com:8788')).status).toBe(403);
    expect((await submit('localhost:8080', 'http://localhost:8080')).status).toBe(403);
    expect((await submit('localhost:8788', 'http://localhost:8788', 'text/plain')).status).toBe(400);
  });

  test('public origins count only in explicit open mode', async () => {
    const origins = publicOrigins({ GALIOT_PUBLIC_ORIGINS: 'https://galiot.example.com' });
    const submit = (open: boolean | undefined) => handleAppRequest(
      new Request('http://galiot.example.com/api/s3/sessions', {
        method: 'POST', headers: { host: 'galiot.example.com', 'content-type': 'application/json' }, body: sessionBody(),
      }),
      { expectedToken: null, open, publicOrigins: origins, sessions: new SessionStore(), lookup: LOOKUP, listenerPort: 8788 },
    );
    expect((await submit(undefined)).status).toBe(403);
    expect((await submit(true)).status).toBe(200);
  });

  test('a gate-free loopback request that a proxy forwarded is refused', async () => {
    const options = { expectedToken: null, sessions: new SessionStore(), lookup: LOOKUP, listenerPort: 8788 };
    const submit = (headers: Record<string, string> = {}) => handleAppRequest(
      new Request('http://localhost:8788/api/s3/sessions', {
        method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: sessionBody(),
      }), options,
    );
    expect((await submit()).status).toBe(200);
    expect((await submit({ 'x-forwarded-for': '198.51.100.7' })).status).toBe(403);
    expect((await submit({ forwarded: 'for=198.51.100.7' })).status).toBe(403);
    expect((await submit({ 'x-forwarded-host': 'galiot.example.com' })).status).toBe(403);
    expect((await submit({ 'x-real-ip': '198.51.100.7' })).status).toBe(403);
  });

  test('new sessions open at a limited rate when a limiter is configured', async () => {
    let now = 0;
    const sessionRateLimiter = new SessionRateLimiter(2, () => now);
    const limited = { expectedToken: GATE, sessions: new SessionStore(), lookup: LOOKUP, sessionRateLimiter };
    expect((await open(limited)).status).toBe(200);
    expect((await open(limited)).status).toBe(200);
    const refused = await open(limited);
    expect(refused.status).toBe(429);
    expect(Number(refused.headers.get('retry-after'))).toBeGreaterThan(0);
    expect(refused.headers.get('cache-control')).toBe('no-store');
    const body = await refused.json() as { ok: boolean; reason: string; error: string };
    expect(body.reason).toBe('capacity');
    expect(body.error).toContain('Too many new sessions');
    now += 30_000;
    expect((await open(limited)).status).toBe(200);

    const unlimited = { expectedToken: GATE, sessions: new SessionStore(), lookup: LOOKUP };
    for (let index = 0; index < 10; index++) expect((await open(unlimited)).status).toBe(200);
  });

  test('one session cannot create more than its allowance of share links', async () => {
    const options = { expectedToken: GATE, sessions: new SessionStore(), lookup: LOOKUP, forward: scripted([]).forward };
    const created = await open(options);
    const { result: { sessionId } } = await created.json() as { result: { sessionId: string } };
    const other = await open(options);
    const { result: { sessionId: otherId } } = await other.json() as { result: { sessionId: string } };
    for (let index = 0; index < 50; index++) {
      expect((await handleAppRequest(callRequest(sessionId, { op: 'share', key: `file-${index}.pdf` }), options)).status).toBe(200);
    }
    const refused = await handleAppRequest(callRequest(sessionId, { op: 'share', key: 'one-too-many.pdf' }), options);
    expect(refused.status).toBe(503);
    expect(((await refused.json()) as { reason: string }).reason).toBe('capacity');
    const refusedWrite = await handleAppRequest(callRequest(sessionId, { op: 'shareWrite', key: 'upload.bin' }), options);
    expect(refusedWrite.status).toBe(503);
    expect((await handleAppRequest(callRequest(otherId, { op: 'share', key: 'file.pdf' }), options)).status).toBe(200);
  });

  test('open listeners allow configured TLS authorities and literal addresses', async () => {
    const origins = publicOrigins({ GALIOT_PUBLIC_ORIGINS: ' https://galiot.example.com , https://galiot.example.com:8443' });
    const options = { expectedToken: null, open: true, listenerPort: 8788, publicOrigins: origins, sessions: new SessionStore(), lookup: LOOKUP };
    const submit = (host: string, origin: string) => handleAppRequest(new Request('http://' + host + '/api/s3/sessions', {
      method: 'POST', headers: { host, origin, 'content-type': 'application/json' }, body: sessionBody(),
    }), options);
    expect((await submit('galiot.example.com', origins[0]!)).status).toBe(200);
    expect((await submit('galiot.example.com:8443', origins[1]!)).status).toBe(200);
    expect((await submit('10.0.0.5:8899', 'http://10.0.0.5:8899')).status).toBe(200);
    expect((await submit('example.com:8788', 'http://example.com:8788')).status).toBe(403);
    expect((await submit('galiot.example.com', 'https://example.com')).status).toBe(403);
    expect((await submit('galiot.example.com:444', 'https://galiot.example.com:444')).status).toBe(403);
    expect(() => publicOrigins({ GALIOT_PUBLIC_ORIGINS: 'https://example.com/path' })).toThrow('GALIOT_PUBLIC_ORIGINS');
  });

  test('object downloads sandbox the response and retain only safe media headers', async () => {
    const { forward } = scripted([
      { body: 'document', headers: { 'content-type': 'text/html', 'set-cookie': 'fixture=1', location: '/other' } },
      { body: 'part', status: 206, headers: { 'content-type': 'video/mp4', 'content-range': 'bytes 0-3/8', 'x-amz-version-id': 'video-version' } },
    ]);
    const options = { expectedToken: GATE, sessions: new SessionStore(), lookup: LOOKUP, forward };
    const created = await open(options);
    const { result: { sessionId } } = await created.json() as { result: { sessionId: string } };
    const shared = await handleAppRequest(callRequest(sessionId, { op: 'share', key: 'file.pdf' }), options);
    const { result: { url } } = await shared.json() as { result: { url: string } };
    const read = () => new Request('http://127.0.0.1' + url);
    const document = await handleAppRequest(read(), options);
    expect(document.headers.get('content-type')).toBe('application/octet-stream');
    expect(document.headers.get('content-disposition')).toStartWith('attachment');
    expect(document.headers.get('content-security-policy')).toContain('sandbox');
    expect(document.headers.get('x-content-type-options')).toBe('nosniff');
    expect(document.headers.has('set-cookie')).toBe(false);
    expect(document.headers.has('location')).toBe(false);
    const media = await handleAppRequest(read(), options);
    expect(media.status).toBe(206);
    expect(media.headers.get('content-type')).toBe('video/mp4');
    expect(media.headers.get('content-range')).toBe('bytes 0-3/8');
    expect(media.headers.get('x-amz-version-id')).toBe('video-version');
  });

  test('SVG objects render as images without exposing an inline SVG document', async () => {
    const svg = await Bun.file(new URL('../../public/favicon.svg', import.meta.url)).text();
    const types = ['application/octet-stream', 'image/svg+xml', 'text/xml', 'image/svg+xml', 'application/octet-stream'];
    const { forward } = scripted(types.map(type => ({
      body: svg, headers: { 'content-type': type, 'content-disposition': 'attachment' },
    })));
    const options = { expectedToken: GATE, sessions: new SessionStore(), lookup: LOOKUP, forward };
    const { result: { sessionId } } = await (await open(options)).json() as { result: { sessionId: string } };
    const token = options.sessions.mintMedia(sessionId, 'icons/logo.SVG')!;
    const url = `http://127.0.0.1/api/s3/media/${token}`;
    for (const type of types.slice(0, 3)) {
      const image = await handleAppRequest(new Request(url, { headers: { 'sec-fetch-dest': 'image' } }), options);
      expect(image.headers.get('content-type')).toBe('image/svg+xml');
      expect(image.headers.get('content-disposition')).toBeNull();
      expect(image.headers.get('x-galiot-object-type')).toBe(type);
      expect(image.headers.get('content-security-policy')).toContain('sandbox');
      expect(await image.text()).toBe(svg);
    }
    for (const headers of [new Headers({ 'sec-fetch-dest': 'document' }), new Headers()]) {
      const download = await handleAppRequest(new Request(url, { headers }), options);
      expect(download.headers.get('content-type')).toBe('application/octet-stream');
      expect(download.headers.get('content-disposition')).toStartWith('attachment');
    }
  });

  test('raster image MIME and attachment overrides apply only to successful image preview requests', async () => {
    const headers = { 'content-type': 'application/octet-stream', 'content-disposition': 'attachment' };
    const { forward } = scripted([200, 200, 200, 404].map(status => ({ status, headers })));
    const options = { expectedToken: GATE, sessions: new SessionStore(), lookup: LOOKUP, forward };
    const { result: { sessionId } } = await (await open(options)).json() as { result: { sessionId: string } };
    const path = `http://localhost/api/s3/sessions/${sessionId}/object?key=photo.PNG`;
    const get = (dest: string, query = '') => handleAppRequest(new Request(path + query, {
      headers: { 'x-galiot-access-token': GATE, 'sec-fetch-dest': dest },
    }), options);
    const image = await get('image');
    expect(image.headers.get('content-type')).toBe('image/png');
    expect(image.headers.has('content-disposition')).toBe(false);
    for (const response of [await get('document'), await get('image', '&raw=1')]) {
      expect(response.headers.get('content-type')).toBe('application/octet-stream');
      expect(response.headers.get('content-disposition')).toStartWith('attachment');
    }
    const missing = await get('image');
    expect(missing.status).toBe(404);
    expect(missing.headers.get('content-type')).not.toBe('image/png');
  });

  test('transfer reads transmit the stored bytes of encoded S3 objects', async () => {
    const metadata = { 'content-type': 'text/plain', 'content-encoding': 'gzip', 'etag': '"stored"' };
    const { forward } = scripted([{ headers: metadata, body: 'stored bytes' }]);
    const options = { expectedToken: GATE, sessions: new SessionStore(), lookup: LOOKUP, forward };
    const { result: { sessionId } } = await (await open(options)).json() as { result: { sessionId: string } };
    const response = await handleAppRequest(new Request(`http://localhost/api/s3/sessions/${sessionId}/object?key=test&raw=1`, {
      headers: { 'x-galiot-access-token': GATE },
    }), options);
    expect(response.headers.has('content-encoding')).toBe(false);
    expect(response.headers.get('content-type')).toBe('application/octet-stream');
    expect(response.headers.get('etag')).toBe('"stored"');
    expect(await response.text()).toBe('stored bytes');
  });

  test('a different store cannot confirm revocation of an issued link', async () => {
    const options = { expectedToken: GATE, sessions: new SessionStore(), lookup: LOOKUP };
    const { result: { sessionId } } = await (await open(options)).json() as { result: { sessionId: string } };
    const token = options.sessions.mintMedia(sessionId, 'one.txt')!;
    expect(new SessionStore().revokeMedia(token)).toBe(false);
    expect(options.sessions.revokeMedia(token)).toBe(true);
    expect(options.sessions.revokeMedia(token)).toBe(true);
  });

  test('idle credential cleanup runs without a subsequent request', async () => {
    const store = new SessionStore();
    const id = store.create(JSON.parse(sessionBody()));
    const grant = store.mintMedia(id, 'sample.txt', { ttlMs: 10 });
    const wiped: string[] = [];
    const revoked: string[] = [];
    const destroy = store.destroy.bind(store);
    const revoke = store.revokeMedia.bind(store);
    store.destroy = session => { wiped.push(session); destroy(session); };
    store.revokeMedia = token => { revoked.push(token); return revoke(token); };
    store.use(id, 10);
    // The expiry timer is real: poll for its effect instead of guessing how long it takes.
    for (const deadline = Date.now() + 1000; !(wiped.includes(id) && revoked.includes(grant!)) && Date.now() < deadline;) {
      await Bun.sleep(1);
    }
    expect(wiped).toContain(id);
    expect(revoked).toContain(grant!);
  });
});

const LIST_TWO =
  '<ListBucketResult><IsTruncated>false</IsTruncated>' +
  '<Contents><Key>a/x.txt</Key><Size>1</Size></Contents>' +
  '<Contents><Key>a/y.txt</Key><Size>2</Size></Contents>' +
  '</ListBucketResult>';

describe('automatic editor verification', () => {
  function gateway(mode: 'enforce' | 'ignore' | 'reject-all' | 'deny-cleanup', bodyGate = Promise.resolve()) {
    const writes: { path: string; ifMatch: string | null; ifNoneMatch: string | null; length: string | null }[] = [];
    const deletes: { path: string; versionId: string | null }[] = [];
    const versions = new Map<string, { text: string; eTag: string }>();
    let revision = 0;
    const forward: NonNullable<Parameters<typeof handleAppRequest>[1]['forward']> = async (url, _addresses, request, headers) => {
      if (url.searchParams.has('list-type')) return new Response(LIST_TWO);
      const probe = url.pathname.startsWith('/staging-bucket/.galiot-editor-check/');
      if (!probe) {
        if (request.method === 'PUT' && headers.get('if-match') === '"user-revision"') return new Response(null, { status: 200 });
        throw new Error('Unexpected upstream request');
      }
      const latest = [...versions.values()].at(-1);
      if (request.method === 'GET') {
        return latest ? new Response(latest.text, { headers: { etag: latest.eTag } }) : new Response(null, { status: 404 });
      }
      if (request.method === 'DELETE') {
        const versionId = url.searchParams.get('versionId');
        deletes.push({ path: url.pathname, versionId });
        if (mode === 'deny-cleanup') return new Response(null, { status: 403 });
        if (!versionId || !versions.delete(versionId)) return new Response(null, { status: 400 });
        return new Response(null, { status: 204 });
      }
      const ifMatch = headers.get('if-match');
      writes.push({ path: url.pathname, ifMatch, ifNoneMatch: headers.get('if-none-match'), length: headers.get('content-length') });
      await bodyGate;
      if (ifMatch && mode !== 'ignore' && (mode === 'reject-all' || ifMatch !== latest?.eTag)) {
        return new Response(null, { status: 412 });
      }
      const versionId = `version-${++revision}`;
      versions.set(versionId, { text: await request.text(), eTag: `"${versionId}"` });
      return new Response(null, { headers: { 'x-amz-version-id': versionId } });
    };
    return { forward, writes, deletes, versions };
  }

  async function editorSession(options: Parameters<typeof handleAppRequest>[1], extra: Record<string, unknown> = {}) {
    const response = await open(options, sessionBody({ bucket: 'staging-bucket', verifyEditorWrites: true, ...extra }));
    const { result } = await response.json() as { result: { sessionId: string } };
    return result.sessionId;
  }

  async function support(id: string, options: Parameters<typeof handleAppRequest>[1]) {
    const response = await handleAppRequest(callRequest(id, { op: 'editorWriteSupport' }), options);
    return (await response.json() as { result: { conditionalPut: boolean; issue?: string } }).result;
  }

  function save(id: string, options: Parameters<typeof handleAppRequest>[1]) {
    return handleAppRequest(new Request(`http://localhost/api/s3/sessions/${id}/object?key=accounting.txt`, {
      method: 'PUT', body: 'new content',
      headers: { 'content-length': '11', 'if-match': '"user-revision"', 'x-galiot-access-token': GATE },
    }), options);
  }

  test('listing validates supplied continuation tokens without replaying page one', async () => {
    const fake = gateway('enforce');
    let calls = 0;
    const options = { expectedToken: GATE, sessions: new SessionStore(), lookup: LOOKUP,
      forward: ((...args: Parameters<typeof fake.forward>) => { calls++; return fake.forward(...args); }) };
    const id = await editorSession(options, { verifyEditorWrites: false });
    for (const token of ['', 'x'.repeat(4097), 'bad\u0000token', null, 123]) {
      const response = await handleAppRequest(callRequest(id, { op: 'list', continuationToken: token }), options);
      expect(response.status).toBe(400);
      expect((await response.json()).error).toMatch(/continuation token/i);
    }
    expect(calls).toBe(0);
    expect((await handleAppRequest(callRequest(id, { op: 'list', continuationToken: 'x'.repeat(4096) }), options)).status).toBe(200);
    expect(calls).toBe(1);
  });

  test('starts after listing without blocking it; one server-side proof enables only that session’s saves', async () => {
    const resume = Promise.withResolvers<void>();
    const fake = gateway('enforce', resume.promise);
    let now = Date.now();
    const options = { expectedToken: GATE, sessions: new SessionStore(() => now), lookup: LOOKUP, forward: fake.forward };
    const id = await editorSession(options);
    expect(fake.writes).toHaveLength(0);
    try {
      const listed = await handleAppRequest(callRequest(id, { op: 'list' }), options);
      expect((await listed.json()).ok).toBe(true);
      expect((await save(id, options)).status).toBe(501);
    } finally {
      resume.resolve();
    }
    expect(await Promise.all([support(id, options), support(id, options)])).toEqual([{ conditionalPut: true }, { conditionalPut: true }]);
    expect(fake.writes).toHaveLength(3);
    expect(fake.writes[0]).toMatchObject({ ifNoneMatch: '*', ifMatch: null });
    expect(Number(fake.writes[0]?.length)).toBeGreaterThan(0);
    expect(fake.writes[1]?.ifMatch).not.toBe(fake.writes[2]?.ifMatch);
    expect(fake.writes[2]?.ifMatch).toBe('"version-1"');
    const key = fake.writes[0]?.path ?? '';
    expect(key).toStartWith('/staging-bucket/.galiot-editor-check/');
    expect(new Set(fake.writes.map(write => write.path))).toEqual(new Set([key]));
    expect(fake.deletes).toEqual([{ path: key, versionId: 'version-1' }, { path: key, versionId: 'version-2' }]);
    expect(fake.versions.size).toBe(0);
    expect((await save(id, options)).status).toBe(200);
    const other = await editorSession(options, { verifyEditorWrites: false, conditionalPut: true });
    expect((await handleAppRequest(callRequest(other, { op: 'list' }), options)).status).toBe(200);
    expect((await support(other, options)).conditionalPut).toBe(false);
    expect((await save(other, options)).status).toBe(501);
    expect(fake.writes).toHaveLength(3);

    now += 10 * 60_000;
    expect((await save(id, options)).status).toBe(501);
    expect((await support(id, options)).conditionalPut).toBe(true);
    expect(fake.writes).toHaveLength(6);
    expect(fake.writes[3]?.path).not.toBe(key);
    options.sessions.destroy(id);
    expect((await save(id, options)).status).toBe(404);
  });

  test('closing the session mid-check still removes the acknowledged test object', async () => {
    const fake = gateway('enforce');
    const sessions = new SessionStore();
    let id = '';
    const forward: typeof fake.forward = async (url, addresses, request, headers) => {
      const response = await fake.forward(url, addresses, request, headers);
      if (request.method === 'PUT') sessions.destroy(id);
      return response;
    };
    const options = { expectedToken: GATE, sessions, lookup: LOOKUP, forward };
    id = await editorSession(options);
    const response = await handleAppRequest(callRequest(id, { op: 'editorWriteSupport' }), options);
    expect(response.status).toBe(404);
    expect(fake.writes).toHaveLength(1);
    expect(fake.deletes).toEqual([{ path: fake.writes[0]?.path ?? '', versionId: 'version-1' }]);
    expect(fake.deletes[0]?.path).toStartWith('/staging-bucket/.galiot-editor-check/');
    expect(fake.versions.size).toBe(0);
  });

  for (const [mode, message] of [
    ['ignore', 'mismatched ETag'], ['reject-all', 'current ETag'], ['deny-cleanup', '.galiot-editor-check/'],
  ] as const) {
    test(`keeps the editor read-only when the gateway responds with ${mode}`, async () => {
      const fake = gateway(mode);
      const options = { expectedToken: GATE, sessions: new SessionStore(), lookup: LOOKUP, forward: fake.forward };
      const id = await editorSession(options);
      const first = await support(id, options);
      expect(first.conditionalPut).toBe(false);
      expect(first.issue).toContain(message);
      expect(await support(id, options)).toEqual(first);
      expect((await save(id, options)).status).toBe(501);
      expect(fake.writes).toHaveLength(mode === 'ignore' ? 2 : 3);
      expect(fake.versions.size).toBe(mode === 'deny-cleanup' ? 2 : 0);
    });
  }
});

describe('server-side file operations', () => {
  let previousConditions: string | undefined;
  beforeEach(() => {
    previousConditions = process.env.GALIOT_S3_CONDITIONS;
    process.env.GALIOT_S3_CONDITIONS = JSON.stringify({ 'https://s3.example.com/archive/': ['put', 'move', 'copy-create', 'multipart-create'] });
  });
  afterEach(() => {
    if (previousConditions === undefined) delete process.env.GALIOT_S3_CONDITIONS;
    else process.env.GALIOT_S3_CONDITIONS = previousConditions;
  });

  test('a call whose body finishes after session destruction never reaches S3', async () => {
    const sessions = new SessionStore();
    const { calls, forward } = scripted([]);
    const options = { expectedToken: GATE, sessions, lookup: LOOKUP, forward };
    const { result: { sessionId } } = await (await open(options)).json() as { result: { sessionId: string } };
    const release = Promise.withResolvers<void>();
    const request = new Request(`http://127.0.0.1/api/s3/sessions/${sessionId}/call`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-galiot-access-token': GATE },
      body: new ReadableStream<Uint8Array>({
        async pull(controller) {
          await release.promise;
          controller.enqueue(new TextEncoder().encode(JSON.stringify({ op: 'putText', key: 'late.txt', body: 'late' })));
          controller.close();
        },
      }),
      duplex: 'half',
    } as RequestInit);

    const pending = handleAppRequest(request, options);
    await Promise.resolve();
    sessions.destroy(sessionId);
    release.resolve();

    expect((await pending).status).toBe(404);
    expect(calls).toHaveLength(0);
  });

  test('destroying a session during rename prevents the later source delete', async () => {
    const sessions = new SessionStore();
    const scriptedUpstream = scripted([
      { headers: { 'content-length': '1', etag: '"source"' } },
      { body: '<CopyObjectResult><ETag>"copy"</ETag></CopyObjectResult>' },
    ]);
    let sessionId = '';
    const forward: typeof scriptedUpstream.forward = async (...args) => {
      const response = await scriptedUpstream.forward(...args);
      if (scriptedUpstream.calls.length === 2) sessions.destroy(sessionId);
      return response;
    };
    const options = { expectedToken: GATE, sessions, lookup: LOOKUP, forward };
    const opened = await open(options);
    sessionId = ((await opened.json()) as { result: { sessionId: string } }).result.sessionId;

    const response = await handleAppRequest(callRequest(sessionId, {
      op: 'rename', sourceKey: 'source.txt', destKey: 'destination.txt',
    }), options);

    expect(response.status).toBe(404);
    expect(scriptedUpstream.calls.map(call => call.method)).toEqual(['HEAD', 'PUT']);
  });

  test('uncertified buckets offer read-only editing and retain move sources without an upstream operation', async () => {
    process.env.GALIOT_S3_CONDITIONS = JSON.stringify({ 'https://s3.example.com/other/': ['put', 'move'] });
    const { calls, forward } = scripted([]);
    const options = { expectedToken: GATE, sessions: new SessionStore(), lookup: LOOKUP, forward };
    const { result } = await (await open(options)).json() as { result: { sessionId: string } };
    const support = await handleAppRequest(callRequest(result.sessionId, { op: 'editorWriteSupport' }), options);
    expect(await support.json()).toMatchObject({ ok: true, result: { conditionalPut: false } });
    const rename = await handleAppRequest(callRequest(result.sessionId, { op: 'rename', sourceKey: 'a', destKey: 'b' }), options);
    expect(rename.status).toBe(400);
    expect(calls).toHaveLength(0);
  });
  test('copy signs a copy-source header and never moves bytes through the caller', async () => {
    const sessions = new SessionStore();
    const { calls, forward } = scripted([
      { headers: { 'content-length': '10', 'content-type': 'text/plain' } },
      { body: '<CopyObjectResult><ETag>"copied"</ETag></CopyObjectResult>' },
    ]);
    const options = { expectedToken: GATE, sessions, lookup: LOOKUP, forward };
    const created = await open(options);
    const sessionId = ((await created.json()) as { result: { sessionId: string } }).result.sessionId;

    const response = await handleAppRequest(callRequest(sessionId, { op: 'copy', sourceKey: 'a.txt', destKey: 'b.txt' }), options);
    expect(response.status).toBe(200);
    expect(((await response.json()) as { result: { copied: number } }).result.copied).toBe(1);
    expect(calls[0]?.method).toBe('HEAD');
    expect(calls[1]?.method).toBe('PUT');
    expect(calls[1]?.headers['x-amz-copy-source']).toBe('/archive/a.txt');
    expect(calls[1]?.headers['if-none-match']).toBe('*');
    expect(calls[1]?.url).toBe('https://s3.example.com/archive/b.txt');
  });

  test('rename copies every key and reports that all sources were retained', async () => {
    const sessions = new SessionStore();
    const { calls, forward } = routed({
      'GET /archive/': { body: LIST_TWO },
      'HEAD /archive/b/x.txt': { status: 404 },
      'HEAD /archive/b/y.txt': { status: 404 },
      'HEAD /archive/a/x.txt': { headers: { 'content-length': '1', etag: '"source-x"' } },
      'HEAD /archive/a/y.txt': { headers: { 'content-length': '2', etag: '"source-y"' } },
      'PUT /archive/b/x.txt': { body: '<CopyObjectResult><ETag>"x"</ETag></CopyObjectResult>' },
      'PUT /archive/b/y.txt': { body: '<CopyObjectResult><ETag>"y"</ETag></CopyObjectResult>' },
    });
    const options = { expectedToken: GATE, sessions, lookup: LOOKUP, forward };
    const created = await open(options);
    const sessionId = ((await created.json()) as { result: { sessionId: string } }).result.sessionId;

    const response = await handleAppRequest(callRequest(sessionId, { op: 'rename', sourceKey: 'a/', destKey: 'b/' }), options);
    expect(response.status).toBe(200);
    const result = await response.json() as { ok: boolean; error: string; result?: unknown };
    expect(result.ok).toBe(false);
    expect(result.error).toContain('Copied 2 objects. All sources were retained');
    expect(result.error).toContain('Automatic deletion is unsafe');
    expect(result.result).toBeUndefined();
    // Order across keys is not asserted: copies run concurrently. What is pinned is the
    // listing first, the exact set of calls, and each destination checked before it is written.
    expect(calls[0]).toMatchObject({ method: 'GET', path: '/archive/' });
    expect(calls.map(c => `${c.method} ${c.path}`).sort()).toEqual([
      'GET /archive/',
      'HEAD /archive/a/x.txt', 'HEAD /archive/a/y.txt', 'HEAD /archive/b/x.txt', 'HEAD /archive/b/y.txt',
      'PUT /archive/b/x.txt', 'PUT /archive/b/y.txt',
    ]);
    for (const name of ['x.txt', 'y.txt']) {
      const preflight = calls.findIndex(c => c.method === 'HEAD' && c.path === `/archive/b/${name}`);
      const write = calls.findIndex(c => c.method === 'PUT' && c.path === `/archive/b/${name}`);
      expect(preflight).toBeGreaterThanOrEqual(0);
      expect(preflight).toBeLessThan(write);
    }
    const put = (name: string) => calls.find(c => c.method === 'PUT' && c.path === `/archive/b/${name}`);
    expect(put('x.txt')?.headers).toMatchObject({ 'x-amz-copy-source': '/archive/a/x.txt', 'x-amz-copy-source-if-match': '"source-x"', 'if-none-match': '*' });
    expect(put('y.txt')?.headers['x-amz-copy-source']).toBe('/archive/a/y.txt');
    expect(calls.some(c => c.method === 'DELETE')).toBe(false);
  });

  test.each(['copy', 'rename'])('%s stops before writing when a later folder member already exists', async op => {
    // Answered by path, not by arrival order: the destination checks run concurrently.
    const { calls, forward } = routed({
      'GET /archive/': { body: LIST_TWO },
      'HEAD /archive/b/x.txt': { status: 404 },
      'HEAD /archive/b/y.txt': {},
    });
    const options = { expectedToken: GATE, sessions: new SessionStore(), lookup: LOOKUP, forward };
    const { result } = await (await open(options)).json() as { result: { sessionId: string } };
    const res = await handleAppRequest(callRequest(result.sessionId, { op, sourceKey: 'a/', destKey: 'b/' }), options);
    expect(await res.json()).toMatchObject({ ok: false, status: 409, error: expect.stringContaining('b/y.txt') });
    expect(calls.map(c => c.method)).toEqual(['GET', 'HEAD', 'HEAD']);
  });

  test('a conflict on the third of ten objects starts no new copy and reports a truthful count', async () => {
    const names = Array.from({ length: 10 }, (_, i) => `o${i}.txt`);
    const listing = '<ListBucketResult><IsTruncated>false</IsTruncated>' +
      names.map(n => `<Contents><Key>a/${n}</Key><Size>1</Size></Contents>`).join('') + '</ListBucketResult>';
    const events: string[] = [];
    const forward = async (url: URL, _addresses: readonly ProxyAddress[], request: Request): Promise<Response> => {
      const name = url.pathname.split('/').pop() ?? '';
      if (request.method === 'GET') return new Response(listing);
      if (request.method === 'HEAD' && url.pathname.startsWith('/archive/b/')) return new Response(null, { status: 404 });
      if (request.method === 'HEAD') {
        events.push(`start ${name}`);
        await new Promise(resolve => setTimeout(resolve, 2));
        return new Response(null, { headers: { 'content-length': '1', etag: '"strong"' } });
      }
      if (name === 'o2.txt') {
        events.push('failure observed');
        return new Response('', { status: 412 });
      }
      // The other running copies stay busy past the failure, so no worker is free to start a fifth.
      await new Promise(resolve => setTimeout(resolve, 40));
      events.push(`done ${name}`);
      return new Response('<CopyObjectResult><ETag>"x"</ETag></CopyObjectResult>');
    };
    const options = { expectedToken: GATE, sessions: new SessionStore(), lookup: LOOKUP, forward };
    const { result } = await (await open(options)).json() as { result: { sessionId: string } };
    const res = await handleAppRequest(callRequest(result.sessionId, { op: 'copy', sourceKey: 'a/', destKey: 'b/' }), options);
    const failure = await res.json() as { ok: boolean; status: number; error: string };
    expect(failure).toMatchObject({ ok: false, status: 409 });
    expect(failure.error).toContain('Copy to "b/o2.txt" stopped');
    expect(failure.error).toContain('All sources were retained');
    const reported = Number(/Copied (\d+) of 10/.exec(failure.error)?.[1]);
    expect(reported).toBeLessThanOrEqual(9);
    // The count matches the copies that actually completed, including those running at the failure.
    expect(reported).toBe(events.filter(e => e.startsWith('done ')).length);
    // Nothing starts after the failure is observed, and the tail of the folder is never copied.
    const failedAt = events.indexOf('failure observed');
    expect(events.slice(failedAt).some(e => e.startsWith('start '))).toBe(false);
    expect(events.filter(e => e.startsWith('start ')).length).toBeLessThan(10);
  });

  test('a destination created after preflight stops a rename and all source keys survive', async () => {
    const { calls, forward } = routed({
      'GET /archive/': { body: LIST_TWO },
      'HEAD /archive/b/x.txt': { status: 404 },
      'HEAD /archive/b/y.txt': { status: 404 },
      'HEAD /archive/a/x.txt': { headers: { etag: '"first"' } },
      'HEAD /archive/a/y.txt': { headers: { etag: '"second"' } },
      'PUT /archive/b/x.txt': { body: '<CopyObjectResult><ETag>"first"</ETag></CopyObjectResult>' },
      'PUT /archive/b/y.txt': { status: 412 },
    });
    const options = { expectedToken: GATE, sessions: new SessionStore(), lookup: LOOKUP, forward };
    const { result } = await (await open(options)).json() as { result: { sessionId: string } };
    const res = await handleAppRequest(callRequest(result.sessionId, { op: 'rename', sourceKey: 'a/', destKey: 'b/' }), options);
    const failure = await res.json() as { ok: boolean; status: number; error: string };
    expect(failure).toMatchObject({ ok: false, status: 409 });
    expect(failure.error).toContain('Copy to "b/y.txt" stopped');
    expect(failure.error).toContain('Copied 1 of 2');
    expect(failure.error).toContain('All sources were retained');
    expect(calls.filter(c => c.method === 'PUT').map(c => c.path).sort()).toEqual(['/archive/b/x.txt', '/archive/b/y.txt']);
    expect(calls.filter(c => c.method === 'PUT').every(c => c.headers['if-none-match'] === '*')).toBe(true);
    expect(calls.some(c => c.method === 'DELETE')).toBe(false);
  });

  test('source conditions alone do not authorize writes to the destination', async () => {
    process.env.GALIOT_S3_CONDITIONS = JSON.stringify({ 'https://s3.example.com/archive/': ['put', 'copy', 'move'] });
    const { calls, forward } = scripted([{}]);
    const options = { expectedToken: GATE, sessions: new SessionStore(), lookup: LOOKUP, forward };
    const { result } = await (await open(options)).json() as { result: { sessionId: string } };
    const res = await handleAppRequest(callRequest(result.sessionId, { op: 'copy', sourceKey: 'a', destKey: 'b' }), options);
    expect(await res.json()).toMatchObject({ ok: false, error: expect.stringContaining('copy-create') });
    expect(calls.map(c => c.method)).toEqual(['HEAD']);
  });

  test('an overlapping ancestor move stops before copying', async () => {
    // Moving p/a/ to p/ maps the nested a/y onto the source p/a/y.
    const listing = LIST_TWO.replace('a/y.txt', 'p/a/y.txt').replace('a/x.txt', 'p/a/a/y.txt');
    const { calls, forward } = scripted([{ body: listing }]);
    const options = { expectedToken: GATE, sessions: new SessionStore(), lookup: LOOKUP, forward };
    const { result } = await (await open(options)).json() as { result: { sessionId: string } };
    const res = await handleAppRequest(callRequest(result.sessionId, { op: 'rename', sourceKey: 'p/a/', destKey: 'p/' }), options);
    expect(res.status).toBe(400);
    expect(calls.map(call => call.method)).toEqual(['GET']);
  });

  test('a provider error inside HTTP 200 keeps the source', async () => {
    const { calls, forward } = scripted([
      { headers: { etag: '"source"', 'content-length': '12' } },
      { body: '<Error><Code>InternalError</Code></Error>' },
    ]);
    const options = { expectedToken: GATE, sessions: new SessionStore(), lookup: LOOKUP, forward };
    const { result } = await (await open(options)).json() as { result: { sessionId: string } };
    const res = await handleAppRequest(callRequest(result.sessionId, { op: 'rename', sourceKey: 'a.txt', destKey: 'b.txt' }), options);
    expect(await res.json()).toMatchObject({ ok: false, code: 'InternalError' });
    expect(calls.map(call => call.method)).toEqual(['HEAD', 'PUT']);
  });

  test('multipart move pins every part and aborts a failed completion while retaining the source', async () => {
    const { calls, forward } = scripted([
      { headers: { etag: '"source"', 'x-amz-version-id': 'observed', 'content-length': String(5 * 1024 ** 3 + 1) } },
      { body: '<InitiateMultipartUploadResult><UploadId>upload</UploadId></InitiateMultipartUploadResult>' },
      ...Array.from({ length: 11 }, () => ({ body: '<CopyPartResult><ETag>"part"</ETag></CopyPartResult>' })),
      { body: '<Error><Code>InvalidPart</Code></Error>' }, {},
    ]);
    const options = { expectedToken: GATE, sessions: new SessionStore(), lookup: LOOKUP, forward };
    const { result } = await (await open(options)).json() as { result: { sessionId: string } };
    const res = await handleAppRequest(callRequest(result.sessionId, { op: 'rename', sourceKey: 'a', destKey: 'b' }), options);
    expect(await res.json()).toMatchObject({ ok: false, code: 'InvalidPart' });
    const parts = calls.filter(call => call.method === 'PUT');
    expect(calls.find(call => call.method === 'POST' && new URL(call.url).searchParams.has('uploadId'))?.headers['if-none-match']).toBe('*');
    expect(parts).toHaveLength(11);
    for (const part of parts) {
      expect(part.headers['x-amz-copy-source-if-match']).toBe('"source"');
      expect(part.headers['x-amz-copy-source']).toBe('/archive/a?versionId=observed');
    }
    const deletes = calls.filter(call => call.method === 'DELETE');
    expect(deletes.map(call => new URL(call.url).pathname)).toEqual(['/archive/b']);
    expect(new URL(deletes[0]!.url).searchParams.get('uploadId')).toBe('upload');
  });

  test('an unverified gateway cannot assemble a multipart copy from mutable source revisions', async () => {
    process.env.GALIOT_S3_CONDITIONS = JSON.stringify({ 'https://s3.example.com/archive/': ['multipart-create'] });
    const { calls, forward } = scripted([
      { headers: { etag: '"mutable"', 'content-length': String(5 * 1024 ** 3 + 1), 'x-amz-version-id': 'null' } },
    ]);
    const options = { expectedToken: GATE, sessions: new SessionStore(), lookup: LOOKUP, forward };
    const { result } = await (await open(options)).json() as { result: { sessionId: string } };
    const res = await handleAppRequest(callRequest(result.sessionId, { op: 'copy', sourceKey: 'a', destKey: 'b' }), options);
    expect(res.status).toBe(400);
    expect(calls.map(c => c.method)).toEqual(['HEAD']);
  });

  test('streamed editor writes forward the strong read ETag, MIME, length and provider conflict', async () => {
    const { calls, forward } = scripted([{ status: 412 }]);
    const options = { expectedToken: GATE, sessions: new SessionStore(), lookup: LOOKUP, forward };
    const { result } = await (await open(options)).json() as { result: { sessionId: string } };
    const req = new Request('http://127.0.0.1/api/s3/sessions/' + result.sessionId + '/object?key=a', {
      method: 'PUT', body: '',
      headers: { 'x-galiot-access-token': GATE, 'content-length': '0', 'if-match': '"observed"', 'content-type': 'application/json' },
    });
    expect((await handleAppRequest(req, options)).status).toBe(412);
    expect(calls[0]?.headers['if-match']).toBe('"observed"');
    expect(calls[0]?.headers['content-type']).toBe('application/json');
    expect(calls[0]?.headers['content-length']).toBe('0');
  });

  test('an unversioned source is retained because its ETag cannot identify a concurrent replacement', async () => {
    const { calls, forward } = scripted([
      { headers: { etag: '"same-bytes"', 'content-length': '12' } },
      { body: '<CopyObjectResult><ETag>"same-bytes"</ETag></CopyObjectResult>' },
    ]);
    const options = { expectedToken: GATE, sessions: new SessionStore(), lookup: LOOKUP, forward };
    const { result } = await (await open(options)).json() as { result: { sessionId: string } };
    const res = await handleAppRequest(callRequest(result.sessionId, { op: 'rename', sourceKey: 'a.txt', destKey: 'b.txt' }), options);
    expect(await res.json()).toMatchObject({ ok: false, error: expect.stringContaining('All sources were retained') });
    expect(calls.map(call => call.method)).toEqual(['HEAD', 'PUT']);
    expect(calls[1]?.headers['x-amz-copy-source-if-match']).toBe('"same-bytes"');
  });

  test('a version-pinned copy retains the source, including the null version on suspended buckets', async () => {
    for (const versionId of ['v1', 'null']) {
      const { calls, forward } = scripted([
        { headers: { etag: '"same-bytes"', 'x-amz-version-id': versionId, 'content-length': '4' } },
        { body: '<CopyObjectResult><ETag>"same-bytes"</ETag></CopyObjectResult>' },
      ]);
      const options = { expectedToken: GATE, sessions: new SessionStore(), lookup: LOOKUP, forward };
      const { result } = await (await open(options)).json() as { result: { sessionId: string } };
      const res = await handleAppRequest(callRequest(result.sessionId, { op: 'rename', sourceKey: 'a', destKey: 'b' }), options);
      expect(await res.json()).toMatchObject({ ok: false, error: expect.stringContaining('All sources were retained') });
      expect(calls.map(c => c.method)).toEqual(['HEAD', 'PUT']);
      expect(calls[1]?.headers['x-amz-copy-source']).toBe('/archive/a?versionId=' + versionId);
    }
  });

  test('a folder cannot be moved inside itself', async () => {
    const sessions = new SessionStore();
    const { calls, forward } = scripted([]);
    const options = { expectedToken: GATE, sessions, lookup: LOOKUP, forward };
    const created = await open(options);
    const sessionId = ((await created.json()) as { result: { sessionId: string } }).result.sessionId;
    const response = await handleAppRequest(callRequest(sessionId, { op: 'rename', sourceKey: 'a/', destKey: 'a/sub/' }), options);
    expect(response.status).toBe(400);
    expect(calls).toHaveLength(0);
  });

  test('createFolder puts an empty object at a slash-terminated key', async () => {
    const sessions = new SessionStore();
    const { calls, forward } = scripted([{ headers: { etag: '"d"' } }]);
    const options = { expectedToken: GATE, sessions, lookup: LOOKUP, forward };
    const created = await open(options);
    const sessionId = ((await created.json()) as { result: { sessionId: string } }).result.sessionId;
    const response = await handleAppRequest(callRequest(sessionId, { op: 'createFolder', key: 'docs/' }), options);
    expect(response.status).toBe(200);
    expect(calls[0]?.method).toBe('PUT');
    expect(calls[0]?.url).toBe('https://s3.example.com/archive/docs/');
  });

  test('a server-originated PUT carries Content-Length, not chunked encoding', async () => {
    const sessions = new SessionStore();
    const { calls, forward } = scripted([{ headers: { etag: '"p"' } }]);
    const options = { expectedToken: GATE, sessions, lookup: LOOKUP, forward };
    const created = await open(options);
    const sessionId = ((await created.json()) as { result: { sessionId: string } }).result.sessionId;
    const response = await handleAppRequest(callRequest(sessionId, { op: 'putText', key: 'a.txt', body: 'hello server', contentType: 'text/plain' }), options);
    expect(response.status).toBe(200);
    expect(calls[0]?.headers['content-length']).toBe('12');
    expect(calls[0]?.headers['transfer-encoding']).toBeUndefined();
  });

  test('head reports the storage class the bucket sends', async () => {
    const sessions = new SessionStore();
    const { forward } = scripted([{ headers: { 'content-length': '5', 'content-type': 'text/plain', etag: '"e"', 'x-amz-storage-class': 'GLACIER' } }]);
    const options = { expectedToken: GATE, sessions, lookup: LOOKUP, forward };
    const created = await open(options);
    const sessionId = ((await created.json()) as { result: { sessionId: string } }).result.sessionId;
    const response = await handleAppRequest(callRequest(sessionId, { op: 'head', key: 'a.txt' }), options);
    const result = ((await response.json()) as { result: { storageClass: string | null; contentLength: number } }).result;
    expect(result.storageClass).toBe('GLACIER');
    expect(result.contentLength).toBe(5);
  });

  test('a server share link reads without the gate and is cut off by a gated revoke', async () => {
    const sessions = new SessionStore();
    const { calls, forward } = scripted([{ body: 'object bytes' }, { body: 'still readable' }]);
    const options = { expectedToken: GATE, sessions, lookup: LOOKUP, forward };
    const created = await open(options);
    const sessionId = ((await created.json()) as { result: { sessionId: string } }).result.sessionId;

    const shared = await handleAppRequest(callRequest(sessionId, { op: 'share', key: 'a.txt', expiresIn: 3600 }), options);
    const url = ((await shared.json()) as { result: { url: string } }).result.url;
    expect(url.startsWith('/api/s3/media/')).toBe(true);

    const read = await handleAppRequest(new Request(`http://127.0.0.1${url}`), options);
    expect(read.status).toBe(200);
    expect(await read.text()).toBe('object bytes');
    // The link holds a presigned URL for this object, not keys to sign with.
    expect(calls[0]?.url).toStartWith('https://s3.example.com/archive/a.txt?');
    expect(calls[0]?.url).toContain('X-Amz-Signature=');
    expect(calls[0]?.headers.authorization).toBeUndefined();

    // The operator's vault locks and the session dies; an issued link must not.
    const closed = await handleAppRequest(new Request(`http://127.0.0.1/api/s3/sessions/${sessionId}`, {
      method: 'DELETE',
      headers: { 'x-galiot-access-token': GATE },
    }), options);
    expect(closed.status).toBe(200);
    const afterLock = await handleAppRequest(new Request(`http://127.0.0.1${url}`), options);
    expect(afterLock.status).toBe(200);
    expect(await afterLock.text()).toBe('still readable');

    const anonymousRevoke = await handleAppRequest(new Request(`http://127.0.0.1${url}`, { method: 'DELETE' }), options);
    expect(anonymousRevoke.status).toBe(403);

    const revoke = await handleAppRequest(new Request(`http://127.0.0.1${url}`, {
      method: 'DELETE',
      headers: { 'x-galiot-access-token': GATE },
    }), options);
    expect(((await revoke.json()) as { result: { revoked: boolean } }).result.revoked).toBe(true);

    const after = await handleAppRequest(new Request(`http://127.0.0.1${url}`), options);
    expect(after.status).toBe(404);
  });

  test('listVersions filters to the exact key and reports delete markers', async () => {
    const sessions = new SessionStore();
    const { calls, forward } = scripted([
      { body:
        '<ListVersionsResult>' +
        '<Version><Key>a.txt</Key><VersionId>v2</VersionId><IsLatest>true</IsLatest><LastModified>2026-01-02T00:00:00Z</LastModified><Size>9</Size><ETag>"b"</ETag></Version>' +
        '<DeleteMarker><Key>a.txt</Key><VersionId>v3</VersionId><IsLatest>false</IsLatest><LastModified>2026-01-03T00:00:00Z</LastModified></DeleteMarker>' +
        '<Version><Key>a.txt.bak</Key><VersionId>v9</VersionId><IsLatest>true</IsLatest><Size>1</Size></Version>' +
        '</ListVersionsResult>' },
    ]);
    const options = { expectedToken: GATE, sessions, lookup: LOOKUP, forward };
    const created = await open(options);
    const sessionId = ((await created.json()) as { result: { sessionId: string } }).result.sessionId;
    const response = await handleAppRequest(callRequest(sessionId, { op: 'listVersions', key: 'a.txt' }), options);
    const result = ((await response.json()) as { result: { versions: { versionId: string; isDeleteMarker: boolean }[]; unversioned: boolean } }).result;
    expect(result.versions.map((v) => v.versionId)).toEqual(['v3', 'v2']);
    expect(result.versions[0]?.isDeleteMarker).toBe(true);
    expect(result.unversioned).toBe(false);
    expect(calls[0]?.url).toContain('versions=');
    expect(calls[0]?.url).toContain('prefix=a.txt');
  });

  test('restoreVersion copies the old version onto the same key', async () => {
    const sessions = new SessionStore();
    const { calls, forward } = scripted([
      { headers: { 'content-length': '12', etag: '"v1tag"', 'x-amz-version-id': 'v1' } },
      { body: '<CopyObjectResult><ETag>"r"</ETag></CopyObjectResult>' },
    ]);
    const options = { expectedToken: GATE, sessions, lookup: LOOKUP, forward };
    const created = await open(options);
    const sessionId = ((await created.json()) as { result: { sessionId: string } }).result.sessionId;
    const response = await handleAppRequest(callRequest(sessionId, { op: 'restoreVersion', key: 'a.txt', versionId: 'v1' }), options);
    expect(response.status).toBe(200);
    expect(calls[0]?.method).toBe('HEAD');
    expect(calls[0]?.url).toBe('https://s3.example.com/archive/a.txt?versionId=v1');
    expect(calls[1]?.method).toBe('PUT');
    expect(calls[1]?.headers['x-amz-copy-source']).toBe('/archive/a.txt?versionId=v1');
    expect(calls[1]?.headers['if-none-match']).toBeUndefined();
    expect(calls[1]?.url).toBe('https://s3.example.com/archive/a.txt');
  });

  test('a version above 5 GiB is restored by a pinned multipart copy that overwrites by design', async () => {
    const { calls, forward } = scripted([
      { headers: { 'content-length': String(6 * 1024 ** 3), etag: '"big"', 'x-amz-version-id': 'v1' } },
      { body: '<InitiateMultipartUploadResult><UploadId>upload</UploadId></InitiateMultipartUploadResult>' },
      ...Array.from({ length: 12 }, () => ({ body: '<CopyPartResult><ETag>"part"</ETag></CopyPartResult>' })),
      { body: '<CompleteMultipartUploadResult><ETag>"done"</ETag></CompleteMultipartUploadResult>' },
    ]);
    const options = { expectedToken: GATE, sessions: new SessionStore(), lookup: LOOKUP, forward };
    const { result } = await (await open(options)).json() as { result: { sessionId: string } };
    const response = await handleAppRequest(callRequest(result.sessionId, { op: 'restoreVersion', key: 'big.bin', versionId: 'v1' }), options);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ ok: true, result: { restored: true } });
    expect(calls[0]).toMatchObject({ method: 'HEAD', url: 'https://s3.example.com/archive/big.bin?versionId=v1' });
    expect(calls[1]?.method).toBe('POST');
    expect(new URL(calls[1]!.url).searchParams.has('uploads')).toBe(true);
    const parts = calls.filter(call => call.method === 'PUT');
    expect(parts).toHaveLength(12);
    for (const part of parts) {
      expect(new URL(part.url).searchParams.has('partNumber')).toBe(true);
      expect(part.headers['x-amz-copy-source']).toContain('versionId=v1');
    }
    const complete = calls.at(-1)!;
    expect(complete.method).toBe('POST');
    expect(new URL(complete.url).searchParams.get('uploadId')).toBe('upload');
    expect(complete.headers['if-none-match']).toBeUndefined();
    expect(calls.some(call => call.method === 'DELETE')).toBe(false);
  });

  test('a multipart copy carries the source metadata and content headers', async () => {
    const { calls, forward } = scripted([
      {
        headers: {
          'content-length': String(6 * 1024 ** 3),
          etag: '"big"',
          'x-amz-version-id': 'v1',
          'content-type': 'video/mp4',
          'x-amz-meta-owner': 'a',
          'cache-control': 'max-age=60',
          'content-disposition': 'inline',
          'x-amz-storage-class': 'STANDARD_IA',
        },
      },
      { body: '<InitiateMultipartUploadResult><UploadId>upload</UploadId></InitiateMultipartUploadResult>' },
      ...Array.from({ length: 12 }, () => ({ body: '<CopyPartResult><ETag>"part"</ETag></CopyPartResult>' })),
      { body: '<CompleteMultipartUploadResult><ETag>"done"</ETag></CompleteMultipartUploadResult>' },
    ]);
    const options = { expectedToken: GATE, sessions: new SessionStore(), lookup: LOOKUP, forward };
    const { result } = await (await open(options)).json() as { result: { sessionId: string } };
    const response = await handleAppRequest(callRequest(result.sessionId, { op: 'copy', sourceKey: 'big.bin', destKey: 'copy.bin' }), options);
    expect(await response.json()).toMatchObject({ ok: true, result: { copied: 1 } });
    const create = calls.find(call => call.method === 'POST' && new URL(call.url).searchParams.has('uploads'));
    expect(create?.headers).toMatchObject({
      'x-amz-meta-owner': 'a',
      'cache-control': 'max-age=60',
      'content-disposition': 'inline',
      'content-type': 'video/mp4',
    });
    expect(create?.headers['x-amz-storage-class']).toBeUndefined();
  });

  test('a client that disconnects mid-copy stops the remaining copies', async () => {
    const copyResult = { body: '<CopyObjectResult><ETag>"copy"</ETag></CopyObjectResult>' };
    const source = { headers: { 'content-length': '1', etag: '"source"' } };
    const upstream = scripted([
      { body: '<ListBucketResult><IsTruncated>false</IsTruncated>' +
        ['a', 'b', 'c'].map(name => `<Contents><Key>dir/${name}</Key><Size>1</Size></Contents>`).join('') +
        '</ListBucketResult>' },
      { status: 404 }, { status: 404 }, { status: 404 },
      source, copyResult, source, copyResult, source, copyResult,
    ]);
    const disconnect = new AbortController();
    const forward: typeof upstream.forward = async (...args) => {
      const response = await upstream.forward(...args);
      if (args[2].method === 'PUT') disconnect.abort();
      return response;
    };
    const options = { expectedToken: GATE, sessions: new SessionStore(), lookup: LOOKUP, forward };
    const { result } = await (await open(options)).json() as { result: { sessionId: string } };
    const response = await handleAppRequest(new Request(`http://127.0.0.1/api/s3/sessions/${result.sessionId}/call`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-galiot-access-token': GATE },
      body: JSON.stringify({ op: 'copy', sourceKey: 'dir/', destKey: 'out/' }),
      signal: disconnect.signal,
    }), options);
    expect(response.status).toBe(502);
    expect(upstream.calls.filter(call => call.method === 'PUT')).toHaveLength(1);
  });

  test('a client that disconnects mid multipart copy still aborts the upload upstream', async () => {
    const upstream = scripted([
      { headers: { 'content-length': String(6 * 1024 ** 3), etag: '"big"', 'x-amz-version-id': 'v1' } },
      { body: '<InitiateMultipartUploadResult><UploadId>upload</UploadId></InitiateMultipartUploadResult>' },
      ...Array.from({ length: 12 }, () => ({ body: '<CopyPartResult><ETag>"part"</ETag></CopyPartResult>' })),
      { status: 204 },
    ]);
    const disconnect = new AbortController();
    const forward: typeof upstream.forward = async (...args) => {
      const response = await upstream.forward(...args);
      if (args[2].method === 'PUT' && new URL(args[0]).searchParams.has('partNumber')) disconnect.abort();
      return response;
    };
    const options = { expectedToken: GATE, sessions: new SessionStore(), lookup: LOOKUP, forward };
    const { result } = await (await open(options)).json() as { result: { sessionId: string } };
    const response = await handleAppRequest(new Request(`http://127.0.0.1/api/s3/sessions/${result.sessionId}/call`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-galiot-access-token': GATE },
      body: JSON.stringify({ op: 'copy', sourceKey: 'big.bin', destKey: 'copy.bin' }),
      signal: disconnect.signal,
    }), options);
    expect(response.status).toBe(502);
    expect(upstream.calls.filter(call => call.method === 'PUT')).toHaveLength(1);
    const aborts = upstream.calls.filter(call => call.method === 'DELETE');
    expect(aborts).toHaveLength(1);
    expect(new URL(aborts[0]!.url).pathname).toBe('/archive/copy.bin');
    expect(new URL(aborts[0]!.url).searchParams.get('uploadId')).toBe('upload');
  });

  test('an unreachable endpoint ends a probe within the attempt timeout', async () => {
    const forward = (_url: URL, _addresses: readonly ProxyAddress[], request: Request): Promise<Response> =>
      new Promise((_resolve, reject) => {
        request.signal.addEventListener('abort', () => reject(request.signal.reason), { once: true });
      });
    const options = { expectedToken: GATE, sessions: new SessionStore(), lookup: LOOKUP, forward, reachTimeoutMs: 20 };
    const { result } = await (await open(options)).json() as { result: { sessionId: string } };
    const started = Date.now();
    const response = await handleAppRequest(callRequest(result.sessionId, { op: 'probe' }), options);
    expect(await response.json()).toMatchObject({ ok: true, result: { reachable: false, alternateReachable: false } });
    expect(Date.now() - started).toBeLessThan(5_000);
  });

  test('search walks pages and caps matches', async () => {
    const sessions = new SessionStore();
    const page = (keys: string[], truncated: boolean) =>
      `<ListBucketResult><IsTruncated>${truncated}</IsTruncated>` +
      (truncated ? '<NextContinuationToken>next</NextContinuationToken>' : '') +
      keys.map((k) => `<Contents><Key>${k}</Key><Size>1</Size></Contents>`).join('') +
      '</ListBucketResult>';
    const { calls, forward } = scripted([
      { body: page(['docs/report-1.txt', 'img/logo.png'], true) },
      { body: page(['docs/report-2.txt'], false) },
    ]);
    const options = { expectedToken: GATE, sessions, lookup: LOOKUP, forward };
    const created = await open(options);
    const sessionId = ((await created.json()) as { result: { sessionId: string } }).result.sessionId;
    const response = await handleAppRequest(callRequest(sessionId, { op: 'search', query: 'report' }), options);
    const result = ((await response.json()) as { result: { objects: { key: string }[]; scanned: number; truncated: boolean } }).result;
    expect(result.objects.map((o) => o.key)).toEqual(['docs/report-1.txt', 'docs/report-2.txt']);
    expect(result.scanned).toBe(3);
    expect(result.truncated).toBe(false);
    expect(calls).toHaveLength(2);
    expect(calls[1]?.url).toContain('continuation-token=next');
  });

  test('listTree carries sizes and storage classes for folder downloads', async () => {
    const sessions = new SessionStore();
    const { forward } = scripted([
      { body:
        '<ListBucketResult><IsTruncated>false</IsTruncated>' +
        '<Contents><Key>a/x.txt</Key><Size>1</Size><StorageClass>GLACIER</StorageClass></Contents>' +
        '<Contents><Key>a/y.txt</Key><Size>2</Size></Contents>' +
        '</ListBucketResult>' },
    ]);
    const options = { expectedToken: GATE, sessions, lookup: LOOKUP, forward };
    const created = await open(options);
    const sessionId = ((await created.json()) as { result: { sessionId: string } }).result.sessionId;
    const response = await handleAppRequest(callRequest(sessionId, { op: 'listTree', prefix: 'a/' }), options);
    const result = ((await response.json()) as { result: { objects: { key: string; size: number; storageClass: string | null }[] } }).result;
    expect(result.objects).toEqual([
      { key: 'a/x.txt', size: 1, storageClass: 'GLACIER' },
      { key: 'a/y.txt', size: 2, storageClass: null },
    ]);
  });

  test('head surfaces object-lock mode, retain-until, and legal hold', async () => {
    const sessions = new SessionStore();
    const { forward } = scripted([
      { headers: {
        'content-length': '5',
        'x-amz-object-lock-mode': 'COMPLIANCE',
        'x-amz-object-lock-retain-until-date': '2030-01-01T00:00:00Z',
        'x-amz-object-lock-legal-hold': 'ON',
      } },
    ]);
    const options = { expectedToken: GATE, sessions, lookup: LOOKUP, forward };
    const created = await open(options);
    const sessionId = ((await created.json()) as { result: { sessionId: string } }).result.sessionId;
    const response = await handleAppRequest(callRequest(sessionId, { op: 'head', key: 'a.txt' }), options);
    const result = ((await response.json()) as { result: { objectLockMode: string | null; retainUntil: string | null; legalHold: string | null } }).result;
    expect(result.objectLockMode).toBe('COMPLIANCE');
    expect(result.retainUntil).toBe('2030-01-01T00:00:00Z');
    expect(result.legalHold).toBe('ON');
  });

  test('multipart cancellation reports the provider status and error code', async () => {
    const { forward } = scripted([{ status: 403, body: '<Error><Code>AccessDenied</Code><Message>Denied</Message></Error>' }]);
    const options = { expectedToken: GATE, sessions: new SessionStore(), lookup: LOOKUP, forward };
    const { result: { sessionId } } = await (await open(options)).json() as { result: { sessionId: string } };
    const response = await handleAppRequest(callRequest(sessionId, {
      op: 'abortMultipart', key: 'sample.bin', uploadId: 'fixture',
    }), options);
    expect(await response.json()).toMatchObject({ ok: false, operation: 'abortMultipart', status: 403, code: 'AccessDenied' });
  });

  test('restore on a provider without archive tiers reports unsupported, not denied', async () => {
    const sessions = new SessionStore();
    const { forward } = scripted([{ status: 501, body: '<Error><Code>NotImplemented</Code></Error>' }]);
    const options = { expectedToken: GATE, sessions, lookup: LOOKUP, forward };
    const created = await open(options);
    const sessionId = ((await created.json()) as { result: { sessionId: string } }).result.sessionId;
    const response = await handleAppRequest(callRequest(sessionId, { op: 'restore', key: 'a.txt', days: 1 }), options);
    expect(response.status).toBe(200);
    const body = (await response.json()) as { ok: boolean; unsupported: boolean; code: string };
    expect(body.ok).toBe(false);
    expect(body.unsupported).toBe(true);
    expect(body.code).toBe('NotImplemented');
  });

  test('a write grant accepts one bounded PUT without the gate and is revocable', async () => {
    const sessions = new SessionStore();
    const { calls, forward } = scripted([{ headers: { etag: '"u"' } }]);
    const options = { expectedToken: GATE, sessions, lookup: LOOKUP, forward };
    const created = await open(options);
    const sessionId = ((await created.json()) as { result: { sessionId: string } }).result.sessionId;

    const granted = await handleAppRequest(callRequest(sessionId, { op: 'shareWrite', key: 'inbox/a.bin', expiresIn: 3600, maxBytes: 16 }), options);
    const grant = ((await granted.json()) as { result: { url: string; maxBytes: number } }).result;
    expect(grant.url.startsWith('/api/s3/upload/')).toBe(true);
    expect(grant.maxBytes).toBe(16);

    const tooBig = await handleAppRequest(new Request(`http://127.0.0.1${grant.url}`, {
      method: 'PUT',
      headers: { 'content-length': '17' },
      body: 'x'.repeat(17),
    }), options);
    expect(tooBig.status).toBe(413);

    const noLength = await handleAppRequest(new Request(`http://127.0.0.1${grant.url}`, {
      method: 'PUT',
      body: new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('hello'));
          controller.close();
        },
      }),
      duplex: 'half',
    } as RequestInit), options);
    expect(noLength.status).toBe(411);

    const put = () => handleAppRequest(new Request(`http://127.0.0.1${grant.url}`, {
      method: 'PUT',
      headers: { 'content-length': '5', 'content-type': 'application/octet-stream' },
      body: 'hello',
    }), options);
    const results = await Promise.all([put(), put()]);
    expect(results.map(result => result.status).sort()).toEqual([200, 404]);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.method).toBe('PUT');
    expect(calls[0]?.url).toStartWith('https://s3.example.com/archive/inbox/a.bin?');
    expect(calls[0]?.url).toContain('X-Amz-Signature=');
    expect(calls[0]?.headers['content-length']).toBe('5');
    expect(calls[0]?.headers['x-amz-content-sha256']).toBeUndefined();

    const wrongMethod = await handleAppRequest(new Request(`http://127.0.0.1${grant.url}`), options);
    expect(wrongMethod.status).toBe(405);

    const anonRevoke = await handleAppRequest(new Request(`http://127.0.0.1${grant.url}`, { method: 'DELETE' }), options);
    expect(anonRevoke.status).toBe(403);
    const revoke = await handleAppRequest(new Request(`http://127.0.0.1${grant.url}`, {
      method: 'DELETE',
      headers: { 'x-galiot-access-token': GATE },
    }), options);
    expect(revoke.status).toBe(200);
    const after = await handleAppRequest(new Request(`http://127.0.0.1${grant.url}`, {
      method: 'PUT',
      headers: { 'content-length': '5' },
      body: 'hello',
    }), options);
    expect(after.status).toBe(404);
  });

  test('a dispatched empty upload uses its one attempt even if S3 fails', async () => {
    const sessions = new SessionStore();
    const { calls, forward } = scripted([{ status: 503 }]);
    const options = { expectedToken: GATE, sessions, lookup: LOOKUP, forward };
    const { result: { sessionId } } = await (await open(options)).json() as { result: { sessionId: string } };
    const granted = await handleAppRequest(callRequest(sessionId, {
      op: 'shareWrite', key: 'empty.txt', expiresIn: 3600, maxBytes: 16,
    }), options);
    const { url } = ((await granted.json()) as { result: { url: string } }).result;
    const put = () => handleAppRequest(new Request('http://localhost' + url, {
      method: 'PUT', headers: { 'content-length': '0' },
    }), options);
    expect((await put()).status).toBe(502);
    expect((await put()).status).toBe(404);
    expect(calls).toHaveLength(1);
  });

  test('a read grant cannot be used to upload', async () => {
    const sessions = new SessionStore();
    const { forward } = scripted([]);
    const options = { expectedToken: GATE, sessions, lookup: LOOKUP, forward };
    const created = await open(options);
    const sessionId = ((await created.json()) as { result: { sessionId: string } }).result.sessionId;
    const granted = await handleAppRequest(callRequest(sessionId, { op: 'share', key: 'a.txt', expiresIn: 3600 }), options);
    const url = ((await granted.json()) as { result: { url: string } }).result.url;
    const put = await handleAppRequest(new Request(`http://127.0.0.1${url}`, {
      method: 'PUT',
      headers: { 'content-length': '5' },
      body: 'hello',
    }), options);
    expect(put.status).toBe(405);
  });

  test('list-buckets signs the endpoint root and returns the names', async () => {
    const { calls, forward } = scripted([
      { body: '<ListAllMyBucketsResult><Buckets><Bucket><Name>archive</Name></Bucket><Bucket><Name>logs</Name></Bucket></Buckets></ListAllMyBucketsResult>' },
    ]);
    const response = await handleAppRequest(new Request('http://127.0.0.1/api/s3/list-buckets', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-galiot-access-token': GATE },
      body: sessionBody(),
    }), { expectedToken: GATE, lookup: LOOKUP, forward });
    expect(response.status).toBe(200);
    expect(((await response.json()) as { result: { buckets: string[] } }).result.buckets).toEqual(['archive', 'logs']);
    expect(calls[0]?.url).toBe('https://s3.example.com/');
    expect(calls[0]?.headers.authorization).toContain('AWS4-HMAC-SHA256');
  });
});

describe('server-side S3 API', () => {
  test('health reports the gate without calling S3', async () => {
    let called = false;
    const response = await handleAppRequest(new Request('http://127.0.0.1/api/health'), {
      expectedToken: GATE,
      forward: async () => {
        called = true;
        return new Response('no');
      },
    });
    expect(called).toBe(false);
    expect(await response.json()).toEqual({ ok: true, tokenRequired: true, tokenAccepted: false });
  });

  test('a public bind still needs the gate before a session exists', async () => {
    const response = await handleAppRequest(new Request('http://127.0.0.1/api/s3/sessions', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: sessionBody(),
    }), { expectedToken: GATE, sessions: new SessionStore() });
    expect(response.status).toBe(403);
  });

  test('refuses a metadata address and does not open a connection', async () => {
    let forwarded = false;
    const response = await open({
      expectedToken: GATE,
      sessions: new SessionStore(),
      forward: async () => {
        forwarded = true;
        return new Response('no');
      },
    }, sessionBody({ endpoint: 'http://169.254.169.254' }));
    expect(response.status).toBe(400);
    expect(forwarded).toBe(false);
  });

  test('private DNS answers are denied across session, list-buckets, and probe entrypoints', async () => {
    let forwarded = false;
    const options = {
      expectedToken: GATE,
      sessions: new SessionStore(),
      lookup: async () => [{ address: '10.0.0.5', family: 4 }] as ProxyAddress[],
      forward: async () => {
        forwarded = true;
        return new Response('no');
      },
    };
    const control = (path: string) => handleAppRequest(new Request(`http://127.0.0.1${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-galiot-access-token': GATE },
      body: sessionBody(),
    }), options);
    expect((await control('/api/s3/sessions')).status).toBe(400);
    expect((await control('/api/s3/list-buckets')).status).toBe(400);
    expect((await control('/api/s3/probe')).status).toBe(400);
    expect(forwarded).toBe(false);
  });

  test('GET HEAD and PUT recheck policy while exact private origins remain usable', async () => {
    const sessions = new SessionStore();
    const sessionId = sessions.create(JSON.parse(sessionBody()));
    const methods = ['GET', 'HEAD', 'PUT'] as const;
    const calls: string[] = [];
    const lookup = async () => [{ address: '10.0.0.5', family: 4 }] as ProxyAddress[];
    const forward = async (_url: URL, _addresses: readonly ProxyAddress[], request: Request) => {
      calls.push(request.method);
      return new Response(request.method === 'HEAD' ? null : 'ok');
    };
    const objectRequest = (method: typeof methods[number]) => new Request(
      `http://127.0.0.1/api/s3/sessions/${sessionId}/object?key=example.txt`, {
        method,
        headers: {
          'x-galiot-access-token': GATE,
          ...(method === 'PUT' ? { 'content-length': '1' } : {}),
        },
        ...(method === 'PUT' ? { body: 'x' } : {}),
      },
    );

    for (const method of methods) {
      const response = await handleAppRequest(objectRequest(method), { expectedToken: GATE, sessions, lookup, forward });
      expect(response.status).toBe(400);
    }
    expect(calls).toHaveLength(0);

    const targetPolicy = proxyTargetPolicyFromEnv({ [S3_PRIVATE_ORIGINS_ENV]: 'https://s3.example.com' });
    for (const method of methods) {
      const response = await handleAppRequest(objectRequest(method), {
        expectedToken: GATE, sessions, lookup, forward, targetPolicy,
      });
      expect(response.status).toBe(200);
    }
    expect(calls).toEqual([...methods]);
  });

  test('signs and connects only to the session endpoint', async () => {
    const sessions = new SessionStore();
    const calls: { url: string; authorization: string | null; tenant: string | null }[] = [];
    const options = {
      expectedToken: GATE,
      sessions,
      lookup: LOOKUP,
      forward: async (url: URL, _addresses: readonly ProxyAddress[], _request: Request, headers: Headers) => {
        calls.push({
          url: url.toString(),
          authorization: headers.get('authorization'),
          tenant: headers.get('x-tenant-id'),
        });
        return new Response('<ListBucketResult><IsTruncated>false</IsTruncated></ListBucketResult>', {
          status: 200,
          headers: { etag: '"abc"', 'access-control-allow-origin': '*', 'cache-control': 'public' },
        });
      },
    };
    const created = await open(options, sessionBody({
      headers: { 'x-tenant-id': 'acme', 'x-api-key': 'nope' },
    }));
    expect(created.status).toBe(200);
    const sessionId = ((await created.json()) as { result: { sessionId: string } }).result.sessionId;

    const listed = await handleAppRequest(new Request(`http://127.0.0.1/api/s3/sessions/${sessionId}/call`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-galiot-access-token': GATE },
      body: JSON.stringify({ op: 'list', endpoint: 'http://169.254.169.254/latest' }),
    }), options);
    expect(listed.status).toBe(200);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe('https://s3.example.com/archive/?list-type=2');
    expect(calls[0]?.authorization).toContain('AWS4-HMAC-SHA256');
    expect(calls[0]?.tenant).toBe('acme');
    const body = await listed.json() as { ok: boolean; result: { isTruncated: boolean } };
    expect(body.ok).toBe(true);
    expect(body.result.isTruncated).toBe(false);

    const closed = await handleAppRequest(new Request(`http://127.0.0.1/api/s3/sessions/${sessionId}`, {
      method: 'DELETE',
      headers: { 'x-galiot-access-token': GATE },
    }), options);
    expect(closed.status).toBe(200);
    const again = await handleAppRequest(new Request(`http://127.0.0.1/api/s3/sessions/${sessionId}/call`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-galiot-access-token': GATE },
      body: JSON.stringify({ op: 'list' }),
    }), options);
    expect(again.status).toBe(404);
  });
});

describe('multipart bookkeeping', () => {
  async function session(responses: ScriptedResponse[]) {
    const { calls, forward } = scripted(responses);
    const options = { expectedToken: GATE, sessions: new SessionStore(), lookup: LOOKUP, forward };
    const { result: { sessionId } } = await (await open(options)).json() as { result: { sessionId: string } };
    return { calls, options, sessionId };
  }

  test('listParts follows NextPartNumberMarker past the first 1000 parts', async () => {
    const part = (n: number) => `<Part><PartNumber>${n}</PartNumber><ETag>"e${n}"</ETag><Size>5</Size></Part>`;
    const { calls, options, sessionId } = await session([
      { body: `<ListPartsResult><IsTruncated>true</IsTruncated><NextPartNumberMarker>1</NextPartNumberMarker>${part(1)}</ListPartsResult>` },
      { body: `<ListPartsResult><IsTruncated>false</IsTruncated>${part(2)}</ListPartsResult>` },
    ]);
    const response = await handleAppRequest(callRequest(sessionId, { op: 'listParts', key: 'big.bin', uploadId: 'u1' }), options);
    const body = await response.json() as { ok: boolean; result: { parts: { partNumber: number }[] } };
    expect(body.result.parts.map(p => p.partNumber)).toEqual([1, 2]);
    expect(calls).toHaveLength(2);
    expect(calls[1]?.url).toContain('part-number-marker=1');
  });

  test('completeMultipart rejects a malformed part instead of dropping it', async () => {
    const { calls, options, sessionId } = await session([]);
    const response = await handleAppRequest(callRequest(sessionId, {
      op: 'completeMultipart',
      key: 'big.bin',
      uploadId: 'u1',
      parts: [{ PartNumber: 1, ETag: '"a"' }, { PartNumber: '2', ETag: '"b"' }],
    }), options);
    expect(response.status).toBe(400);
    expect(calls).toHaveLength(0);
  });
});

describe('allocation capacity', () => {
  test('a full session table rejects a new session without evicting an active session', async () => {
    const store = new SessionStore();
    const retained = store.create(JSON.parse(sessionBody()));
    for (let i = 1; i < 200; i++) store.create(JSON.parse(sessionBody()));
    const response = await open({ expectedToken: GATE, sessions: store, lookup: LOOKUP });
    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({ ok: false, reason: 'capacity' });
    expect(store.use(retained)?.bucket).toBe('archive');
  });

  test('a full link table rejects a new link without revoking another session’s link', async () => {
    const store = new SessionStore();
    const links = new LinkStore(new MemoryLinkBackend(3));
    const { forward } = scripted([{ body: 'still shared' }]);
    const options = { expectedToken: GATE, sessions: store, links, lookup: LOOKUP, forward };
    const victim = store.create(JSON.parse(sessionBody()));
    const attacker = store.create(JSON.parse(sessionBody()));
    const share = (session: string, key: string) => handleAppRequest(callRequest(session, {
      op: 'share', key, expiresIn: 7 * 24 * 3600,
    }), options);
    const kept = ((await (await share(victim, 'shared.txt')).json()) as { result: { url: string } }).result.url;
    for (let i = 0; i < 2; i++) expect((await share(attacker, `attacker-${i}.txt`)).status).toBe(200);
    const response = await share(attacker, 'overflow.txt');
    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({ ok: false, reason: 'capacity' });
    expect(await (await handleAppRequest(new Request(`http://127.0.0.1${kept}`), options)).text()).toBe('still shared');
  });
});

describe('share link failures', () => {
  test('a link holder never sees upstream addresses in an error', async () => {
    const forward = async (): Promise<Response> => { throw new Error('connect ECONNREFUSED 10.0.0.5:9000'); };
    const options = { expectedToken: GATE, sessions: new SessionStore(), lookup: LOOKUP, forward };
    const { result: { sessionId } } = await (await open(options)).json() as { result: { sessionId: string } };
    const shared = await handleAppRequest(callRequest(sessionId, { op: 'share', key: 'shared.txt', expiresIn: 3600 }), options);
    const { url } = ((await shared.json()) as { result: { url: string } }).result;
    const preview = options.sessions.mintMedia(sessionId, 'shared.txt')!;
    const original = console.error;
    console.error = () => {};
    try {
      for (const path of [url, `/api/s3/media/${preview}`]) {
        const response = await handleAppRequest(new Request(`http://127.0.0.1${path}`), options);
        expect(response.status).toBe(502);
        expect(await response.text()).not.toContain('10.0.0.5');
      }
    } finally {
      console.error = original;
    }
  });

  const ERROR_XML = (code: string) =>
    `<?xml version="1.0"?><Error><Code>${code}</Code><BucketName>archive</BucketName><AWSAccessKeyId>AKIAEXAMPLE</AWSAccessKeyId><RequestId>r1</RequestId></Error>`;

  async function readLink(responses: ScriptedResponse[]) {
    const { forward } = scripted(responses);
    const options = { expectedToken: GATE, sessions: new SessionStore(), lookup: LOOKUP, forward };
    const { result: { sessionId } } = await (await open(options)).json() as { result: { sessionId: string } };
    const shared = await handleAppRequest(callRequest(sessionId, { op: 'share', key: 'report.pdf', expiresIn: 3600 }), options);
    const { url } = ((await shared.json()) as { result: { url: string } }).result;
    return { options, url, sessionId };
  }

  async function quietly<T>(run: () => Promise<T>): Promise<T> {
    const original = console.error;
    console.error = () => {};
    try {
      return await run();
    } finally {
      console.error = original;
    }
  }

  test('a read link answers an S3 error with a fixed message, not the S3 body', async () => {
    const cases: [number, string, number][] = [
      [404, 'NoSuchKey', 404],
      [403, 'SignatureDoesNotMatch', 403],
      [503, 'SlowDown', 502],
    ];
    for (const [upstreamStatus, code, expected] of cases) {
      const { options, url } = await readLink([{ status: upstreamStatus, body: ERROR_XML(code), headers: { 'content-type': 'application/xml' } }]);
      const response = await quietly(() => handleAppRequest(new Request(`http://127.0.0.1${url}`), options));
      expect(response.status).toBe(expected);
      expect(response.headers.get('content-type')).toBe('application/json');
      expect(response.headers.get('content-disposition')).toBeNull();
      const text = await response.text();
      for (const forbidden of ['archive', 'AWSAccessKeyId', 'AKIAEXAMPLE', '<Error>', code]) expect(text).not.toContain(forbidden);
      expect(JSON.parse(text)).toMatchObject({ ok: false });
    }
  });

  test('a read link HEAD answers a refusal with a status and no body', async () => {
    const { options, url } = await readLink([{ status: 404, body: ERROR_XML('NoSuchKey') }]);
    const response = await quietly(() => handleAppRequest(new Request(`http://127.0.0.1${url}`, { method: 'HEAD' }), options));
    expect(response.status).toBe(404);
    expect(await response.text()).toBe('');
  });

  test('read links still relay partial content and not-modified answers', async () => {
    const partial = await readLink([{ status: 206, body: 'ab', headers: { 'content-range': 'bytes 0-1/10' } }]);
    const ranged = await handleAppRequest(new Request(`http://127.0.0.1${partial.url}`, { headers: { range: 'bytes=0-1' } }), partial.options);
    expect(ranged.status).toBe(206);
    expect(ranged.headers.get('content-range')).toBe('bytes 0-1/10');
    expect(await ranged.text()).toBe('ab');

    const unchanged = await readLink([{ status: 304 }]);
    const cached = await handleAppRequest(new Request(`http://127.0.0.1${unchanged.url}`), unchanged.options);
    expect(cached.status).toBe(304);
  });

  test('an upload link answers an S3 refusal with a fixed message, not the S3 body', async () => {
    const { forward } = scripted([{ status: 403, body: ERROR_XML('SignatureDoesNotMatch') }]);
    const options = { expectedToken: GATE, sessions: new SessionStore(), lookup: LOOKUP, forward };
    const { result: { sessionId } } = await (await open(options)).json() as { result: { sessionId: string } };
    const granted = await handleAppRequest(callRequest(sessionId, { op: 'shareWrite', key: 'in.bin', expiresIn: 3600, maxBytes: 16 }), options);
    const { url } = ((await granted.json()) as { result: { url: string } }).result;
    const response = await quietly(() => handleAppRequest(new Request(`http://127.0.0.1${url}`, {
      method: 'PUT', headers: { 'content-length': '5' }, body: 'hello',
    }), options));
    expect(response.status).toBe(403);
    const text = await response.text();
    for (const forbidden of ['archive', 'AWSAccessKeyId', '<Error>', 'SignatureDoesNotMatch']) expect(text).not.toContain(forbidden);
  });

  test('revoking a link stops a download that is already streaming', async () => {
    const encoder = new TextEncoder();
    const forward = async (): Promise<Response> => new Response(new ReadableStream<Uint8Array>({
      start(controller) { controller.enqueue(encoder.encode('first')); },
      // Never closes: only a revoke can end this transfer.
    }), { status: 200 });
    const options = { expectedToken: GATE, sessions: new SessionStore(), lookup: LOOKUP, forward };
    const { result: { sessionId } } = await (await open(options)).json() as { result: { sessionId: string } };
    const shared = await handleAppRequest(callRequest(sessionId, { op: 'share', key: 'big.bin', expiresIn: 3600 }), options);
    const { url } = ((await shared.json()) as { result: { url: string } }).result;

    const response = await handleAppRequest(new Request(`http://127.0.0.1${url}`), options);
    expect(response.status).toBe(200);
    const reader = response.body!.getReader();
    expect(new TextDecoder().decode((await reader.read()).value)).toBe('first');

    const revoke = await handleAppRequest(new Request(`http://127.0.0.1${url}`, {
      method: 'DELETE',
      headers: { 'x-galiot-access-token': GATE },
    }), options);
    expect(revoke.status).toBe(200);

    const outcome = await Promise.race([
      reader.read().then(result => (result.done ? 'ended' : 'data'), () => 'rejected'),
      new Promise<string>(resolve => setTimeout(() => resolve('hung'), 1000)),
    ]);
    expect(['ended', 'rejected']).toContain(outcome);
  });

  test('control answers are never sniffed or framed, and object answers cannot be framed', async () => {
    const { options, url } = await readLink([{ body: 'bytes', headers: { 'content-type': 'application/pdf' } }]);
    const control = await handleAppRequest(new Request('http://127.0.0.1/api/s3/media/missing-token-that-is-long-enough-0000', { method: 'POST' }), options);
    expect(control.headers.get('x-content-type-options')).toBe('nosniff');
    expect(control.headers.get('content-security-policy')).toContain("frame-ancestors 'none'");

    const object = await handleAppRequest(new Request(`http://127.0.0.1${url}`), options);
    expect(object.status).toBe(200);
    expect(object.headers.get('content-security-policy')).toContain("frame-ancestors 'none'");
    expect(await object.text()).toBe('bytes');
  });

  test('an unreachable link store answers 503 without detail, and the app keeps working', async () => {
    const redis = new FakeRedis();
    const { forward } = scripted([{ body: '<ListBucketResult></ListBucketResult>' }]);
    const options = { expectedToken: GATE, sessions: new SessionStore(), links: new LinkStore(new RedisLinkBackend(redis), { key: LINK_KEY }), lookup: LOOKUP, forward };
    const { result: { sessionId } } = await (await open(options)).json() as { result: { sessionId: string } };
    const shared = await handleAppRequest(callRequest(sessionId, { op: 'share', key: 'a.txt', expiresIn: 3600 }), options);
    const { url } = ((await shared.json()) as { result: { url: string } }).result;
    redis.down = true;
    const original = console.error;
    console.error = () => {};
    try {
      const read = await handleAppRequest(new Request(`http://127.0.0.1${url}`), options);
      expect(read.status).toBe(503);
      expect(await read.text()).not.toContain('10.0.0.5');
      const again = await handleAppRequest(callRequest(sessionId, { op: 'share', key: 'a.txt', expiresIn: 3600 }), options);
      expect(again.status).toBe(503);
      expect(await again.json()).toMatchObject({ ok: false, reason: 'links-unavailable' });
      const revoke = await handleAppRequest(new Request(`http://127.0.0.1${url}`, {
        method: 'DELETE', headers: { 'x-galiot-access-token': GATE },
      }), options);
      expect(revoke.status).toBe(503);
    } finally {
      console.error = original;
    }
    const listed = await handleAppRequest(callRequest(sessionId, { op: 'list', prefix: '' }), options);
    expect(listed.status).toBe(200);
  });
});

describe('share links across replicas', () => {
  /** One replica: its own sessions, and the Redis that every replica shares. */
  function replica(redis: FakeRedis, forward: ReturnType<typeof scripted>['forward']) {
    return { expectedToken: GATE, sessions: new SessionStore(), links: new LinkStore(new RedisLinkBackend(redis), { key: LINK_KEY }), lookup: LOOKUP, forward };
  }

  test('a link issued on one replica is served, revoked and claimed on another', async () => {
    const redis = new FakeRedis();
    const { calls, forward } = scripted([{ body: 'served by b' }, { headers: { etag: '"u"' } }]);
    const a = replica(redis, forward);
    const b = replica(redis, forward);
    const { result: { sessionId } } = await (await open(a)).json() as { result: { sessionId: string } };
    const call = async (body: Record<string, unknown>) =>
      ((await (await handleAppRequest(callRequest(sessionId, body), a)).json()) as { result: { url: string } }).result.url;

    const read = await call({ op: 'share', key: 'a.txt', expiresIn: 3600 });
    expect(await (await handleAppRequest(new Request(`http://127.0.0.1${read}`), b)).text()).toBe('served by b');
    const revoke = await handleAppRequest(new Request(`http://127.0.0.1${read}`, {
      method: 'DELETE', headers: { 'x-galiot-access-token': GATE },
    }), b);
    expect(((await revoke.json()) as { result: { revoked: boolean } }).result.revoked).toBe(true);
    expect((await handleAppRequest(new Request(`http://127.0.0.1${read}`), a)).status).toBe(404);

    const upload = await call({ op: 'shareWrite', key: 'inbox/a.bin', expiresIn: 3600, maxBytes: 16 });
    const put = (options: typeof a) => handleAppRequest(new Request(`http://127.0.0.1${upload}`, {
      method: 'PUT', headers: { 'content-length': '5' }, body: 'hello',
    }), options);
    const results = await Promise.all([put(a), put(b)]);
    expect(results.map(result => result.status).sort()).toEqual([200, 404]);
    expect(calls.filter(entry => entry.method === 'PUT')).toHaveLength(1);
  });

  test('the shared store holds sealed presigned URLs, never the S3 keys', async () => {
    const redis = new FakeRedis();
    const { forward } = scripted([]);
    const options = replica(redis, forward);
    const secret = 'wJalrXUtnFEMI-K7MDENG-bPxRfiCYEXAMPLEKEY';
    const created = await open(options, sessionBody({ secretAccessKey: secret }));
    const { result: { sessionId } } = await created.json() as { result: { sessionId: string } };
    const shared = await handleAppRequest(callRequest(sessionId, { op: 'share', key: 'reports/q3.pdf', expiresIn: 3600 }), options);
    const { url } = ((await shared.json()) as { result: { url: string } }).result;

    const dump = JSON.stringify([...redis.data]);
    for (const plain of [secret, 'reports/q3.pdf', 'X-Amz-Signature']) expect(dump).not.toContain(plain);
    const record = await options.links.open(url.split('/').pop()!);
    expect(JSON.stringify(record)).not.toContain(secret);
    expect(record?.get).toContain('X-Amz-Expires=3600');
    expect(record?.get).toContain('X-Amz-Signature=');
    expect(record?.head).toContain('X-Amz-Signature=');
    expect(record?.get).not.toBe(record?.head);
  });

  test('custom headers are signed into the link and sent with it; HEAD has its own URL', async () => {
    const redis = new FakeRedis();
    const { calls, forward } = scripted([{ headers: { 'content-length': '10' } }, { body: '0123456789' }]);
    const options = replica(redis, forward);
    const created = await open(options, sessionBody({ headers: { 'x-tenant': 'blue' } }));
    const { result: { sessionId } } = await created.json() as { result: { sessionId: string } };
    const shared = await handleAppRequest(callRequest(sessionId, { op: 'share', key: 'a.txt', expiresIn: 3600 }), options);
    const { url } = ((await shared.json()) as { result: { url: string } }).result;

    expect((await handleAppRequest(new Request(`http://127.0.0.1${url}`, { method: 'HEAD' }), options)).status).toBe(200);
    await handleAppRequest(new Request(`http://127.0.0.1${url}`, { headers: { range: 'bytes=0-9' } }), options);
    expect(calls.map(entry => entry.method)).toEqual(['HEAD', 'GET']);
    expect(calls[0]?.url).not.toBe(calls[1]?.url);
    for (const entry of calls) {
      expect(entry.headers['x-tenant']).toBe('blue');
      expect(new URL(entry.url).searchParams.get('X-Amz-SignedHeaders')).toBe('host;x-tenant');
    }
    expect(calls[1]?.headers.range).toBe('bytes=0-9');
  });
});

describe('upload integrity', () => {
  test('a valid Content-MD5 reaches S3 with the part; a malformed one is dropped', async () => {
    const { calls, forward } = scripted([{ headers: { etag: '"p1"' } }, { headers: { etag: '"p2"' } }]);
    const options = { expectedToken: GATE, sessions: new SessionStore(), lookup: LOOKUP, forward };
    const { result: { sessionId } } = await (await open(options)).json() as { result: { sessionId: string } };
    const put = (md5: string) => handleAppRequest(new Request(
      `http://127.0.0.1/api/s3/sessions/${sessionId}/part?key=big.bin&uploadId=u1&partNumber=1`, {
        method: 'PUT',
        headers: { 'x-galiot-access-token': GATE, 'content-length': '5', 'content-md5': md5 },
        body: 'hello',
      }), options);
    expect((await put('XUFAKrxLKna5cZ2REBfFkg==')).status).toBe(200);
    expect((await put('not base64 md5')).status).toBe(200);
    expect(calls[0]?.headers['content-md5']).toBe('XUFAKrxLKna5cZ2REBfFkg==');
    expect(calls[1]?.headers['content-md5']).toBeUndefined();
  });
});

describe('input validation', () => {
  async function ready(responses: ScriptedResponse[] = []) {
    const { calls, forward } = scripted(responses);
    const options = { expectedToken: GATE, sessions: new SessionStore(), lookup: LOOKUP, forward };
    const { result } = await (await open(options)).json() as { result: { sessionId: string } };
    return { calls, options, sessionId: result.sessionId };
  }

  test('a key with a dot segment is a 400 before any S3 call', async () => {
    const { calls, options, sessionId } = await ready();
    const head = await handleAppRequest(callRequest(sessionId, { op: 'head', key: 'a/../b.txt' }), options);
    expect(head.status).toBe(400);
    const copy = await handleAppRequest(callRequest(sessionId, { op: 'copy', sourceKey: 'a.txt', destKey: 'a/../b.txt' }), options);
    expect(copy.status).toBe(400);
    expect(((await copy.json()) as { error: string }).error).toContain('destKey');
    expect(calls).toHaveLength(0);
  });

  test('the object and part routes answer a dot-segment key with 400', async () => {
    const { calls, options, sessionId } = await ready();
    const headers = { 'x-galiot-access-token': GATE };
    const get = await handleAppRequest(
      new Request(`http://127.0.0.1/api/s3/sessions/${sessionId}/object?key=${encodeURIComponent('a/./b')}`, { headers }), options);
    expect(get.status).toBe(400);
    const part = await handleAppRequest(new Request(
      `http://127.0.0.1/api/s3/sessions/${sessionId}/part?key=${encodeURIComponent('a/../b')}&uploadId=u&partNumber=1`,
      { method: 'PUT', headers: { ...headers, 'content-length': '1' }, body: 'x' }), options);
    expect(part.status).toBe(400);
    expect(calls).toHaveLength(0);
  });

  test('a bucket name that cannot form a virtual-hosted URL is refused at session creation', async () => {
    const options = { expectedToken: GATE, sessions: new SessionStore(), lookup: LOOKUP };
    const unaddressable = ['a', 'b'].join('#');
    const response = await open(options, sessionBody({ bucket: unaddressable, pathStyle: false }));
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ ok: false, reason: 'bad-target' });
    // The same name fits in a path, which is what a request that does not say gets.
    expect((await open(options, sessionBody({ bucket: unaddressable, pathStyle: undefined }))).status).toBe(200);
  });

  test('an over-long session token is refused, not dropped', async () => {
    const { calls, forward } = scripted([]);
    const options = { expectedToken: GATE, sessions: new SessionStore(), lookup: LOOKUP, forward };
    const sessionToken = 't'.repeat(5000);
    const created = await open(options, sessionBody({ sessionToken }));
    expect(created.status).toBe(400);
    expect(((await created.json()) as { error: string }).error).toContain('4096');
    const buckets = await handleAppRequest(new Request('http://127.0.0.1/api/s3/list-buckets', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-galiot-access-token': GATE },
      body: JSON.stringify({ endpoint: 'https://s3.example.com', region: 'us-east-1', accessKeyId: 'AKIA', secretAccessKey: 'secret', sessionToken }),
    }), options);
    expect(buckets.status).toBe(400);
    expect(calls).toHaveLength(0);
  });

  test('a folder copy needs a slash-terminated destination', async () => {
    const bad = await ready();
    const refused = await handleAppRequest(callRequest(bad.sessionId, { op: 'copy', sourceKey: 'photos/', destKey: 'archive' }), bad.options);
    expect(refused.status).toBe(400);
    expect(bad.calls).toHaveLength(0);

    const good = await ready([{ body: LIST_TWO }, { status: 404 }, {}]);
    const accepted = await handleAppRequest(callRequest(good.sessionId, { op: 'copy', sourceKey: 'a/', destKey: 'archive/' }), good.options);
    expect(accepted.status).toBe(200);
    expect(good.calls.map(c => c.method)).toEqual(['GET', 'HEAD', 'HEAD']);
  });

  test.each([0, 1001, 1.5])('list refuses maxKeys %p', async maxKeys => {
    const { calls, options, sessionId } = await ready();
    const response = await handleAppRequest(callRequest(sessionId, { op: 'list', maxKeys }), options);
    expect(response.status).toBe(400);
    expect(calls).toHaveLength(0);
  });

  test('list accepts maxKeys 500', async () => {
    const { calls, options, sessionId } = await ready([{ body: '<ListBucketResult><IsTruncated>false</IsTruncated></ListBucketResult>' }]);
    const response = await handleAppRequest(callRequest(sessionId, { op: 'list', maxKeys: 500 }), options);
    expect(response.status).toBe(200);
    expect(new URL(calls[0]?.url ?? '').searchParams.get('max-keys')).toBe('500');
  });

  test('a control request over 1 MB is a 413', async () => {
    const { calls, options, sessionId } = await ready();
    const response = await handleAppRequest(callRequest(sessionId, { op: 'list', prefix: 'p'.repeat(1_100_000) }), options);
    expect(response.status).toBe(413);
    expect(calls).toHaveLength(0);
  });

  test('putText with 1.5 MB of text is a 413', async () => {
    const { calls, options, sessionId } = await ready();
    const response = await handleAppRequest(callRequest(sessionId, { op: 'putText', key: 'big.txt', body: 'x'.repeat(1_500_000) }), options);
    expect(response.status).toBe(413);
    expect(calls).toHaveLength(0);
  });

  test('an oversized S3 response is a 502, not the caller\'s 413', async () => {
    const { options, sessionId } = await ready([{ body: 'x'.repeat(9 * 1024 * 1024) }]);
    const original = console.error;
    console.error = () => {};
    try {
      const response = await handleAppRequest(callRequest(sessionId, { op: 'list' }), options);
      expect(response.status).toBe(502);
      expect(((await response.json()) as { error: string }).error).toContain('The S3 response was larger than Galiot accepts.');
    } finally {
      console.error = original;
    }
  });
});

describe('custom headers on session creation', () => {
  const options = () => ({ expectedToken: GATE, sessions: new SessionStore(), lookup: LOOKUP });

  test('more than the allowed number of headers is a 400', async () => {
    const headers = Object.fromEntries(Array.from({ length: 21 }, (_, i) => [`x-h-${i}`, 'v']));
    const response = await open(options(), sessionBody({ headers }));
    expect(response.status).toBe(400);
    expect(JSON.stringify(await response.json())).toContain('Too many or too large custom headers.');
  });

  test('headers totalling 20 KiB are a 400', async () => {
    const headers = Object.fromEntries(Array.from({ length: 20 }, (_, i) => [`x-h-${i}`, 'v'.repeat(1024)]));
    expect((await open(options(), sessionBody({ headers }))).status).toBe(400);
  });

  test('a string-encoded oversized value is a 400', async () => {
    const headers = JSON.stringify({ 'x-h': 'v'.repeat(20 * 1024) });
    expect((await open(options(), sessionBody({ headers }))).status).toBe(400);
  });

  test('a couple of small headers are accepted', async () => {
    const response = await open(options(), sessionBody({ headers: { 'x-tenant-id': 'acme', 'x-request-id': '1' } }));
    expect(response.status).toBe(200);
  });
});

describe('call operations pinned before the api.ts split', () => {
  async function callSession(responses: ScriptedResponse[]) {
    const { calls, forward } = scripted(responses);
    const options = { expectedToken: GATE, sessions: new SessionStore(), lookup: LOOKUP, forward };
    const { result: { sessionId } } = await (await open(options)).json() as { result: { sessionId: string } };
    return { calls, options, sessionId };
  }
  const call = (
    context: { options: Parameters<typeof handleAppRequest>[1]; sessionId: string },
    body: Record<string, unknown>,
  ) => handleAppRequest(callRequest(context.sessionId, body), context.options);

  test('an unknown operation is a 400 and reaches no upstream', async () => {
    const context = await callSession([]);
    const response = await call(context, { op: 'frobnicate' });
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ ok: false, error: 'Unknown S3 operation.' });
    expect((await call(context, {})).status).toBe(400);
    expect(context.calls).toHaveLength(0);
  });

  test('delete sends one batched DeleteObjects request and reports the confirmed keys', async () => {
    const context = await callSession([{
      body: '<DeleteResult><Deleted><Key>a.txt</Key></Deleted><Error><Key>b.txt</Key><Code>AccessDenied</Code><Message>no</Message></Error></DeleteResult>',
    }]);
    const response = await call(context, { op: 'delete', keys: ['a.txt', 'b.txt'] });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      ok: true,
      result: { deleted: ['a.txt'], errors: [{ key: 'b.txt', code: 'AccessDenied', message: 'no' }] },
    });
    expect(context.calls).toHaveLength(1);
    expect(context.calls[0]?.method).toBe('POST');
    expect(context.calls[0]?.url).toContain('delete=');
  });

  test('delete refuses an entry that is not a valid key before any S3 call', async () => {
    const context = await callSession([]);
    for (const keys of [[''], [7], 'a.txt', ['x'.repeat(1025)]]) {
      const response = await call(context, { op: 'delete', keys });
      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({ ok: false, error: 'Every delete entry must be a valid object key.' });
    }
    expect(context.calls).toHaveLength(0);
  });

  test('createMultipart returns the upload id and sends the content type', async () => {
    const context = await callSession([{
      body: '<InitiateMultipartUploadResult><Bucket>archive</Bucket><Key>big.bin</Key><UploadId>upload-9</UploadId></InitiateMultipartUploadResult>',
    }]);
    const response = await call(context, { op: 'createMultipart', key: 'big.bin', contentType: 'application/zip' });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true, result: { uploadId: 'upload-9' } });
    expect(context.calls[0]?.method).toBe('POST');
    expect(context.calls[0]?.url).toContain('/archive/big.bin?uploads=');
    expect(context.calls[0]?.headers['content-type']).toBe('application/zip');
  });

  test('createMultipart refuses a missing or unsafe key before any S3 call', async () => {
    const context = await callSession([]);
    expect((await call(context, { op: 'createMultipart' })).status).toBe(400);
    expect((await call(context, { op: 'createMultipart', key: 'a/../b' })).status).toBe(400);
    expect(context.calls).toHaveLength(0);
  });

  test('deleteVersion deletes exactly the named version', async () => {
    const context = await callSession([{ status: 204 }]);
    const response = await call(context, { op: 'deleteVersion', key: 'a.txt', versionId: 'v2' });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true, result: { deleted: true } });
    expect(context.calls[0]?.method).toBe('DELETE');
    expect(context.calls[0]?.url).toBe('https://s3.example.com/archive/a.txt?versionId=v2');
  });

  test('deleteVersion without a version id is a 400, never a delete marker', async () => {
    const context = await callSession([]);
    const response = await call(context, { op: 'deleteVersion', key: 'a.txt' });
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ ok: false, error: 'versionId is required.' });
    expect(context.calls).toHaveLength(0);
  });

  test('presignGet signs a URL locally, clamps the expiry and makes no upstream call', async () => {
    const context = await callSession([]);
    const response = await call(context, { op: 'presignGet', key: 'dir/file name.txt', expiresIn: 99_999_999 });
    expect(response.status).toBe(200);
    const { result: { url } } = await response.json() as { result: { url: string } };
    const signed = new URL(url);
    expect(signed.origin).toBe('https://s3.example.com');
    expect(signed.pathname).toBe('/archive/dir/file%20name.txt');
    expect(signed.searchParams.get('X-Amz-Expires')).toBe(String(7 * 24 * 3600));
    expect(signed.searchParams.get('X-Amz-Signature')).toMatch(/^[0-9a-f]{64}$/);
    expect(signed.searchParams.get('X-Amz-Credential')).toStartWith('AKIA/');
    expect(context.calls).toHaveLength(0);
    expect((await call(context, { op: 'presignGet', key: 'a/./b' })).status).toBe(400);
  });

  test('presignPut signs the content type and floors the expiry at one second', async () => {
    const context = await callSession([]);
    const response = await call(context, { op: 'presignPut', key: 'up.bin', contentType: 'image/png', expiresIn: 0 });
    expect(response.status).toBe(200);
    const { result: { url } } = await response.json() as { result: { url: string } };
    const signed = new URL(url);
    expect(signed.pathname).toBe('/archive/up.bin');
    expect(signed.searchParams.get('X-Amz-Expires')).toBe('1');
    expect(signed.searchParams.get('X-Amz-SignedHeaders')).toContain('content-type');
    expect(signed.searchParams.get('X-Amz-Signature')).toMatch(/^[0-9a-f]{64}$/);
    expect((await call(context, { op: 'presignPut', key: 'up.bin', contentType: 7 })).status).toBe(400);
    expect(context.calls).toHaveLength(0);
  });

  test('media mints a session-bound preview URL that streams the object and mediaRevoke ends it', async () => {
    const context = await callSession([{ body: 'preview bytes', headers: { 'content-type': 'text/plain' } }]);
    const minted = await call(context, { op: 'media', key: 'notes.txt' });
    expect(minted.status).toBe(200);
    const { result: { url } } = await minted.json() as { result: { url: string } };
    expect(url).toMatch(/^\/api\/s3\/media\/[A-Za-z0-9_-]{32,128}$/);
    const token = url.slice('/api/s3/media/'.length);
    const read = await handleAppRequest(new Request(`http://127.0.0.1${url}`), context.options);
    expect(read.status).toBe(200);
    expect(await read.text()).toBe('preview bytes');
    expect(context.calls[0]?.url).toBe('https://s3.example.com/archive/notes.txt');

    const revoked = await call(context, { op: 'mediaRevoke', token });
    expect(await revoked.json()).toEqual({ ok: true, result: { revoked: true } });
    const gone = await handleAppRequest(new Request(`http://127.0.0.1${url}`), context.options);
    expect(gone.status).toBe(404);
    expect(context.calls).toHaveLength(1);
    const again = await call(context, { op: 'mediaRevoke', token });
    expect(await again.json()).toEqual({ ok: true, result: { revoked: false } });
  });

  test('media pins the requested version and refuses an unsafe key', async () => {
    const context = await callSession([{ body: 'old' }]);
    const minted = await call(context, { op: 'media', key: 'notes.txt', versionId: 'v1' });
    const { result: { url } } = await minted.json() as { result: { url: string } };
    expect((await handleAppRequest(new Request(`http://127.0.0.1${url}`), context.options)).status).toBe(200);
    expect(context.calls[0]?.url).toBe('https://s3.example.com/archive/notes.txt?versionId=v1');
    expect((await call(context, { op: 'media', key: 'a/../b' })).status).toBe(400);
  });

  test('mediaRevoke needs a token, and a preview token from another session is not revoked', async () => {
    const context = await callSession([]);
    const missing = await call(context, { op: 'mediaRevoke' });
    expect(missing.status).toBe(400);
    expect(await missing.json()).toEqual({ ok: false, error: 'token is required.' });
    const other = await open(context.options);
    const { result: { sessionId: otherId } } = await other.json() as { result: { sessionId: string } };
    const token = context.options.sessions.mintMedia(otherId, 'theirs.txt')!;
    const refused = await call(context, { op: 'mediaRevoke', token });
    expect(await refused.json()).toEqual({ ok: true, result: { revoked: false } });
    expect(context.options.sessions.useMedia(token)).not.toBeNull();
  });
});
