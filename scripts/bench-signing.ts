/**
 * Server hot-path benchmark: SigV4 signing cost and folder-copy wall-clock time.
 *
 * 1. Signs 2,000 requests with one AwsClient, without and with a signing-key
 *    cache, and prints milliseconds per request.
 * 2. Copies a 1,000-object folder through the server API against an in-memory
 *    S3 stand-in that adds 5 ms of latency to every request.
 *
 * Usage: bun scripts/bench-signing.ts
 */

import { AwsClient, type AwsClientOptions } from '../src/lib/aws4fetch.ts';
import { handleAppRequest } from '../src/server/api.ts';
import { SessionStore } from '../src/server/sessions.ts';
import type { ProxyAddress } from '../src/server/target.ts';

const SIGN_COUNT = 2000;
const OBJECT_COUNT = 1000;
const LATENCY_MS = 5;
const GATE = 'bench-gate';
const ENDPOINT = 'https://s3.example.com';

/** `signingKeyCache` is passed through a loose type so the script also runs on code without it. */
type BenchOptions = AwsClientOptions & { signingKeyCache?: Map<string, CryptoKey> };

async function benchSigning(label: string, cache?: Map<string, CryptoKey>): Promise<number> {
  const options: BenchOptions = {
    accessKeyId: 'AKIAEXAMPLE000000',
    secretAccessKey: 'secret-example',
    region: 'us-east-1',
    service: 's3',
    ...(cache ? { signingKeyCache: cache } : {}),
  };
  const client = new AwsClient(options);
  const url = 'https://s3.example.com/archive/folder/object.txt';
  // Warm the JIT and WebCrypto before timing.
  for (let i = 0; i < 100; i++) await client.sign(url, { method: 'GET' });
  const start = performance.now();
  for (let i = 0; i < SIGN_COUNT; i++) await client.sign(url, { method: 'GET' });
  const perRequest = (performance.now() - start) / SIGN_COUNT;
  console.log(`sign ${label}: ${perRequest.toFixed(4)} ms/request (${SIGN_COUNT} requests)`);
  return perRequest;
}

const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

function fakeS3() {
  const listing = '<ListBucketResult><IsTruncated>false</IsTruncated>' +
    Array.from({ length: OBJECT_COUNT }, (_, i) => `<Contents><Key>src/obj-${i}.txt</Key><Size>10</Size></Contents>`).join('') +
    '</ListBucketResult>';
  let requests = 0;
  const forward = async (url: URL, _addresses: readonly ProxyAddress[], request: Request): Promise<Response> => {
    requests++;
    await sleep(LATENCY_MS);
    if (request.method === 'GET' && url.searchParams.has('list-type')) return new Response(listing);
    if (request.method === 'HEAD') {
      return url.pathname.includes('/dst/')
        ? new Response(null, { status: 404 })
        : new Response(null, { headers: { 'content-length': '10', etag: '"strong"' } });
    }
    if (request.method === 'PUT') return new Response('<CopyObjectResult><ETag>"copy"</ETag></CopyObjectResult>');
    return new Response('', { status: 200 });
  };
  return { forward, count: () => requests };
}

async function benchCopyTree(): Promise<number> {
  const previous = process.env.GALIOT_S3_CONDITIONS;
  process.env.GALIOT_S3_CONDITIONS = JSON.stringify({ [`${ENDPOINT}/archive/`]: ['put', 'move', 'copy-create', 'multipart-create'] });
  try {
    const { forward, count } = fakeS3();
    const lookup = async () => [{ address: '93.184.216.34', family: 4 }] as ProxyAddress[];
    const options = { expectedToken: GATE, sessions: new SessionStore(), lookup, forward };
    const headers = { 'content-type': 'application/json', 'x-galiot-access-token': GATE };
    const opened = await handleAppRequest(new Request('http://127.0.0.1/api/s3/sessions', {
      method: 'POST', headers,
      body: JSON.stringify({ endpoint: ENDPOINT, region: 'us-east-1', bucket: 'archive', pathStyle: true,
        accessKeyId: 'AKIAEXAMPLE000000', secretAccessKey: 'secret-example' }),
    }), options);
    const { result: { sessionId } } = await opened.json() as { result: { sessionId: string } };
    const start = performance.now();
    const response = await handleAppRequest(new Request(`http://127.0.0.1/api/s3/sessions/${sessionId}/call`, {
      method: 'POST', headers,
      body: JSON.stringify({ op: 'copy', sourceKey: 'src/', destKey: 'dst/' }),
    }), options);
    const elapsed = performance.now() - start;
    const body = await response.json() as { ok: boolean; result?: { copied: number }; error?: string };
    if (!body.ok || body.result?.copied !== OBJECT_COUNT) throw new Error(`copy failed: ${JSON.stringify(body).slice(0, 200)}`);
    console.log(`copyTree ${OBJECT_COUNT} objects at ${LATENCY_MS} ms latency: ${elapsed.toFixed(0)} ms total, ${count()} requests`);
    return elapsed;
  } finally {
    if (previous === undefined) delete process.env.GALIOT_S3_CONDITIONS;
    else process.env.GALIOT_S3_CONDITIONS = previous;
  }
}

await benchSigning('uncached');
await benchSigning('cached  ', new Map());
await benchCopyTree();
