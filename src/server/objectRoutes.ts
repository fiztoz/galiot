import { relayObjectResponse as relay } from './objectResponse.ts';
import { assertSafeObjectKey } from '../s3/url.ts';
import { isStrongETag } from '../s3/clientHeaders.ts';
import { client, type AppApiOptions } from './apiContext.ts';
import { countedDownload } from './metrics.ts';
import { contentMd5Header, json, uploadLength } from './requestBody.ts';
import type { SessionStore, SessionView } from './sessions.ts';

export async function streamObject(
  request: Request,
  session: SessionView,
  key: string,
  options: AppApiOptions,
  versionId?: string,
  raw = false,
): Promise<Response> {
  const s3 = client(session, options);
  const headers: Record<string, string> = {};
  const range = request.headers.get('range');
  if (range && /^bytes=\d+-\d*$/.test(range)) headers.range = range;
  const url = s3.objectUrl(key, versionId ? { versionId } : undefined);
  const upstream = await s3.send(url, { method: request.method, headers, signal: request.signal });
  const response = relay(upstream, request.method, key, request.headers.get('sec-fetch-dest'), raw);
  const metrics = options.metrics;
  // An S3 error body is not file content.
  if (!metrics || !upstream.ok || !response.body) return response;
  const body = countedDownload(response.body, count => metrics.addBytes('download', 'app', count));
  return new Response(body, { status: response.status, headers: response.headers });
}

/** A 400 response when a query-string key cannot be addressed exactly, else null. */
function keyError(key: string): Response | null {
  try {
    assertSafeObjectKey(key);
    return null;
  } catch (error) {
    return json({ ok: false, error: error instanceof Error ? error.message : 'Invalid object key.' }, 400);
  }
}

/**
 * Streamed object reads and writes and multipart part uploads of one session.
 * Returns null for any other path, so the caller answers it.
 */
export async function handleObjectRoute(
  request: Request,
  url: URL,
  rest: string,
  session: SessionView,
  sessionId: string,
  options: AppApiOptions,
  sessions: SessionStore,
): Promise<Response | null> {
  if (rest === '/object' && (request.method === 'GET' || request.method === 'HEAD' || request.method === 'PUT')) {
    const key = url.searchParams.get('key');
    if (!key) return json({ ok: false, error: 'Object key is required.' }, 400);
    const invalidKey = keyError(key);
    if (invalidKey) return invalidKey;
    if (request.method === 'PUT') {
      const length = uploadLength(request);
      if (!length.ok) {
        return json(
          { ok: false, error: length.status === 411 ? 'S3 uploads require Content-Length.' : 'Invalid Content-Length.', reason: 'length-required' },
          length.status,
        );
      }
      const headers: Record<string, string> = {
        'x-amz-content-sha256': 'UNSIGNED-PAYLOAD',
        'content-length': length.length,
        ...contentMd5Header(request),
      };
      const type = request.headers.get('content-type');
      if (type) headers['content-type'] = type;
      const s3 = client(session, options, sessions.editorWriteCheck(sessionId)?.verified === true);
      const ifMatch = request.headers.get('if-match');
      if (ifMatch !== null) {
        if (!isStrongETag(ifMatch)) return json({ ok: false, error: 'A single strong ETag is required.' }, 400);
        if (!s3.supportsCondition('put')) return json({ ok: false, error: 'Conditional writes are unverified for this bucket.' }, 501);
        headers['if-match'] = ifMatch;
      }
      const upstream = await s3.send(s3.objectUrl(key), {
        method: 'PUT',
        headers,
        body: request.body,
        signal: request.signal,
        duplex: 'half',
      } as RequestInit);
      if (upstream.ok) options.metrics?.addBytes('upload', 'app', Number(length.length));
      return relay(upstream, 'PUT');
    }
    const versionId = url.searchParams.get('versionId') ?? undefined;
    return await streamObject(request, session, key, options, versionId, url.searchParams.get('raw') === '1');
  }
  if (rest === '/part' && request.method === 'PUT') {
    const key = url.searchParams.get('key');
    const uploadId = url.searchParams.get('uploadId');
    const partNumber = url.searchParams.get('partNumber');
    if (!key || !uploadId || !partNumber) return json({ ok: false, error: 'Part upload is missing key, uploadId, or partNumber.' }, 400);
    const invalidKey = keyError(key);
    if (invalidKey) return invalidKey;
    const length = uploadLength(request);
    if (!length.ok) {
      return json(
        { ok: false, error: length.status === 411 ? 'S3 uploads require Content-Length.' : 'Invalid Content-Length.', reason: 'length-required' },
        length.status,
      );
    }
    const s3 = client(session, options);
    const upstream = await s3.send(s3.objectUrl(key, { uploadId, partNumber }), {
      method: 'PUT',
      headers: { 'x-amz-content-sha256': 'UNSIGNED-PAYLOAD', 'content-length': length.length, ...contentMd5Header(request) },
      body: request.body,
      signal: request.signal,
      duplex: 'half',
    } as RequestInit);
    if (upstream.ok) options.metrics?.addBytes('upload', 'app', Number(length.length));
    return relay(upstream, 'PUT');
  }
  return null;
}
