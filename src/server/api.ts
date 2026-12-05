import { timingSafeEqual } from 'node:crypto';
import { isIP } from 'node:net';
import { relayObjectResponse as relay } from './objectResponse.ts';
import { assertConnectionEndpoint } from '../s3/endpoint.ts';
import { parseStoredHeaders } from '../s3/customHeaders.ts';
import { assertSafeObjectKey, buildS3Url } from '../s3/url.ts';
import { isStrongETag } from '../s3/clientHeaders.ts';
import { probeEditorWrites } from './editorWriteProbe.ts';
import { isLinkToken, LinkStoreUnavailableError, type LinkRecord } from './links.ts';
import {
  S3_ACCESS_TOKEN_HEADER,
  S3_API_PREFIX,
  S3_HEALTH_PATH,
  S3_PROXY_TOKEN_HEADER,
} from './protocol.ts';
import { SessionStore, SessionStoreCapacityError, type SessionView } from './sessions.ts';
import {
  BlockedProxyTargetError,
  DEFAULT_PROXY_TARGET_POLICY,
  resolveProxyAddresses,
  type ProxyTargetPolicy,
} from './target.ts';
import { checkProxyTarget, isLoopbackHost } from './proxy.ts';
import {
  client,
  linksOf,
  policyOf,
  probe,
  s3Failure,
  storeOf,
  type AppApiOptions,
  type CallContext,
} from './apiContext.ts';
import { handleCopyCall } from './calls/copy.ts';
import { handleLinksCall } from './calls/links.ts';
import { handleMultipartCall } from './calls/multipart.ts';
import { handleObjectsCall } from './calls/objects.ts';
import { handleProbeCall } from './calls/probe.ts';
import { handleVersionsCall } from './calls/versions.ts';
import {
  linkFailure,
  linkStoreFailure,
  linkUpstreamFailure,
  revokeLink,
  sendLink,
  streamLink,
} from './linkRoutes.ts';
import {
  asString,
  BadRequestError,
  contentMd5Header,
  countedBody,
  customHeadersWithinCaps,
  json,
  PayloadTooLargeError,
  readJson,
  UPLOAD_CAP_DEFAULT,
  uploadLength,
} from './requestBody.ts';

export type { AppApiOptions } from './apiContext.ts';
export { UPLOAD_CAP_MAX } from './requestBody.ts';

const SESSION_TOKEN_MAX = 4096;
const SESSION_TOKEN_TOO_LONG = 'Session token is longer than 4096 characters.';

function presentedToken(request: Request): string | null {
  return request.headers.get(S3_ACCESS_TOKEN_HEADER) ?? request.headers.get(S3_PROXY_TOKEN_HEADER);
}

function tokenMatches(presented: string | null, expected: string | null): boolean {
  if (!expected) return true;
  if (!presented) return false;
  const left = Buffer.from(presented);
  const right = Buffer.from(expected);
  if (left.length !== right.length) return false;
  return timingSafeEqual(left, right);
}

function authorized(request: Request, expected: string | null): boolean {
  return tokenMatches(presentedToken(request), expected);
}

const FORWARDED_HEADERS = ['forwarded', 'x-forwarded-for', 'x-forwarded-host', 'x-real-ip'] as const;

/** Browser control calls without a gate must originate at this listener. */
function trustedControlRequest(request: Request, options: AppApiOptions): boolean {
  if (options.expectedToken) return authorized(request, options.expectedToken);
  const url = new URL(request.url);
  const host = request.headers.get('host');
  const port = url.port || (url.protocol === 'https:' ? '443' : '80');
  if (host !== null && host.toLowerCase() !== url.host && host.toLowerCase() !== url.hostname + ':' + port) {
    return false;
  }
  if (request.headers.get('sec-fetch-site') === 'cross-site') return false;
  const origin = request.headers.get('origin');
  // A TLS-terminating proxy must preserve Host. Forwarded headers cannot add
  // an authority to this operator-configured list.
  // Without a gate, a public origin counts only in explicit open mode: the
  // operator then states that the reverse proxy authenticates every request.
  const publicMatch = options.publicOrigins?.some(allowed => {
    const external = new URL(allowed);
    return (external.host === url.host || external.host === host?.toLowerCase()) &&
      (origin === null || origin === allowed);
  });
  if (options.open && publicMatch) return true;
  // A request that a proxy forwarded did not necessarily start on this
  // machine, so a loopback listener address is no proof of a local caller.
  if (!options.publicOrigins?.length && FORWARDED_HEADERS.some(name => request.headers.has(name))) return false;
  const literal = isIP(url.hostname.replace(/^\[|\]$/g, '')) !== 0;
  const onListener = !options.listenerPort || options.listenerPort === Number(port);
  const knownHost = isLoopbackHost(url.hostname) ||
    (options.open && (literal || url.hostname === options.listenerHost?.toLowerCase()));
  return Boolean(knownHost && (onListener || (options.open && literal)) && (origin === null || origin === url.origin));
}

/** Operation groups for `/call`. Each answers only its own operations and returns undefined for any other. */
const CALL_GROUPS = [
  handleObjectsCall,
  handleMultipartCall,
  handleVersionsCall,
  handleCopyCall,
  handleLinksCall,
  handleProbeCall,
] as const;

async function handleCall(
  session: SessionView,
  body: Record<string, unknown>,
  options: AppApiOptions,
  sessions: SessionStore,
  sessionId: string,
  requestSignal?: AbortSignal,
): Promise<Response> {
  const op = asString(body.op, 64);
  // The request signal stops long copies, searches and walks when the browser
  // disconnects. The editor probe below keeps its own lifecycle.
  const s3 = client(session, options, false, requestSignal);
  // Built now, from the decoded session strings, because closing the session
  // wipes the stored credential buffers. Not bound to the session or request
  // signal, and used only to abort a multipart upload that a copy left behind.
  const cleanup = client(session, options, false, undefined, false);
  const verify = () => sessions.startEditorWriteCheck(sessionId, (signal) => {
    if (Object.keys(session.headers).length) {
      return Promise.resolve({ verified: false, issue: 'Automatic verification is unavailable for connections with custom request headers.' });
    }
    // Only the isolated probe may send an unverified If-Match. It generates
    // its own key and never receives a caller-supplied object key. Both clients
    // are built now, from the decoded session strings, because closing the
    // session wipes the stored credential buffers. The cleanup client is not
    // bound to the session signal so it can still delete the probe's objects.
    const probeClient = client(session, options, true);
    const cleanupClient = client(session, options, false, undefined, false);
    return probeEditorWrites(probeClient, signal, cleanupClient);
  });
  const ctx: CallContext = { options, sessions, sessionId, requestSignal, s3, cleanup, verify };
  try {
    for (const handle of CALL_GROUPS) {
      const response = await handle(op, session, body, ctx);
      if (response) return response;
    }
    return json({ ok: false, error: 'Unknown S3 operation.' }, 400);
  } catch (err) {
    if (session.signal?.aborted) return json({ ok: false, error: 'S3 session expired or unknown.' }, 404);
    const failed = s3Failure(err, op ?? 's3');
    if (failed) return failed;
    throw err;
  }
}

function sessionMaterial(
  body: Record<string, unknown>,
  policy: ProxyTargetPolicy = DEFAULT_PROXY_TARGET_POLICY,
): { ok: true; material: Parameters<SessionStore['create']>[0] } | { ok: false; detail: string } {
  const endpoint = asString(body.endpoint, 2048);
  if (!endpoint) return { ok: false, detail: 'Endpoint is required.' };
  try {
    assertConnectionEndpoint(endpoint);
  } catch (error) {
    return { ok: false, detail: error instanceof Error ? error.message : 'Invalid endpoint.' };
  }
  const checked = checkProxyTarget(endpoint.endsWith('/') ? endpoint : `${endpoint}/`, policy);
  if (!checked.ok) return checked;
  const bucket = asString(body.bucket, 255);
  const region = asString(body.region, 64);
  const accessKeyId = asString(body.accessKeyId, 256);
  const secretAccessKey = asString(body.secretAccessKey, 256);
  if (!bucket || !region || !accessKeyId || !secretAccessKey) {
    return { ok: false, detail: 'Region, bucket, and credentials are required.' };
  }
  if (typeof body.sessionToken === 'string' && body.sessionToken.length > SESSION_TOKEN_MAX) {
    return { ok: false, detail: SESSION_TOKEN_TOO_LONG };
  }
  if (!customHeadersWithinCaps(body.headers)) {
    return { ok: false, detail: 'Too many or too large custom headers.' };
  }
  try {
    buildS3Url({ endpoint, bucket, pathStyle: body.pathStyle === true });
  } catch {
    return { ok: false, detail: 'Invalid bucket name for this addressing style.' };
  }
  return {
    ok: true,
    material: {
      endpoint: endpoint.replace(/\/+$/, ''),
      region,
      bucket,
      pathStyle: body.pathStyle === true,
      verifyEditorWrites: body.verifyEditorWrites === true,
      headers: parseStoredHeaders(body.headers),
      accessKeyId,
      secretAccessKey,
      sessionToken: asString(body.sessionToken, SESSION_TOKEN_MAX),
    },
  };
}

async function streamObject(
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
  return relay(upstream, request.method, key, request.headers.get('sec-fetch-dest'), raw);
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
 * Same-origin API. The browser names an operation; this process signs it and
 * calls S3. There is no client-supplied upstream URL.
 */
export async function handleAppRequest(request: Request, options: AppApiOptions): Promise<Response> {
  const url = new URL(request.url);
  const sessions = storeOf(options);

  if (url.pathname === S3_HEALTH_PATH && (request.method === 'GET' || request.method === 'HEAD')) {
    const body = JSON.stringify({
      ok: true,
      tokenRequired: options.expectedToken !== null,
      tokenAccepted: options.expectedToken === null || tokenMatches(presentedToken(request), options.expectedToken),
    });
    return new Response(request.method === 'HEAD' ? null : body, {
      status: 200,
      headers: { 'content-type': 'application/json', 'cache-control': 'no-store' },
    });
  }

  if (request.method === 'OPTIONS') return new Response(null, { status: 204 });

  const links = linksOf(options);
  const expiredLink = () => json({ ok: false, error: 'This link expired or was revoked.' }, 404);

  const media = /^\/api\/s3\/media\/([A-Za-z0-9_-]{32,128})$/.exec(url.pathname);
  if (media) {
    const token = media[1] ?? '';
    // Share links live in the link store; session-bound preview grants live
    // in this process. The token format says which.
    const shareLink = isLinkToken(token);
    // Revoking needs the operator gate, not the bearer token: anyone holding
    // the link can read it, but only the operator can cut it off early.
    if (request.method === 'DELETE') {
      if (!trustedControlRequest(request, options)) {
        return json({ ok: false, error: 'Missing or incorrect server access token.', reason: 'bad-token' }, 403);
      }
      if (shareLink) return revokeLink(links, token);
      return json({ ok: true, result: { revoked: sessions.revokeMedia(token) } }, 200);
    }
    if (request.method === 'GET' || request.method === 'HEAD') {
      if (!shareLink) {
        const grant = sessions.useMedia(token);
        if (!grant) return expiredLink();
        try {
          return await streamObject(request, grant.session, grant.key, options, grant.versionId);
        } catch (err) {
          return linkFailure(err);
        }
      }
      let record: LinkRecord | null;
      try {
        record = await links.open(token);
      } catch (err) {
        return linkStoreFailure(err);
      }
      if (!record || record.kind !== 'read') return expiredLink();
      try {
        return await streamLink(request, record, token, options);
      } catch (err) {
        return linkFailure(err);
      }
    }
    return json({ ok: false, error: 'Read links accept GET only.' }, 405);
  }

  const upload = /^\/api\/s3\/upload\/([A-Za-z0-9_-]{32,128})$/.exec(url.pathname);
  if (upload) {
    const token = upload[1] ?? '';
    if (request.method === 'DELETE') {
      if (!trustedControlRequest(request, options)) {
        return json({ ok: false, error: 'Missing or incorrect server access token.', reason: 'bad-token' }, 403);
      }
      return revokeLink(links, token);
    }
    if (request.method !== 'PUT') {
      return json({ ok: false, error: 'Upload links accept PUT only.' }, 405);
    }
    let grant: LinkRecord | null;
    try {
      grant = await links.open(token);
    } catch (err) {
      return linkStoreFailure(err);
    }
    if (!grant || grant.kind !== 'write') return expiredLink();
    const length = uploadLength(request);
    if (!length.ok) {
      return json(
        { ok: false, error: length.status === 411 ? 'Uploads require Content-Length.' : 'Invalid Content-Length.', reason: 'length-required' },
        length.status,
      );
    }
    const cap = grant.maxBytes ?? UPLOAD_CAP_DEFAULT;
    if (Number(length.length) > cap) {
      return json({ ok: false, error: `This link accepts at most ${cap} bytes.` }, 413);
    }
    if (!request.body && length.length !== '0') return json({ ok: false, error: 'Upload body is empty.' }, 400);
    // All local checks passed. Claim atomically before dispatch: the outcome
    // of a disconnected PUT cannot safely be retried with the same authority,
    // and with a shared store only one replica may win the claim.
    let claimed: LinkRecord | null;
    try {
      claimed = await links.claim(token);
    } catch (err) {
      return linkStoreFailure(err);
    }
    if (!claimed || claimed.kind !== 'write' || !claimed.put) return expiredLink();
    const counted = request.body ? countedBody(request.body, cap) : null;
    // A presigned PUT carries its authority in the URL: no payload-hash header.
    const headers: Record<string, string> = { 'content-length': length.length };
    const type = request.headers.get('content-type');
    if (type) headers['content-type'] = type;
    try {
      const upstream = await sendLink(claimed, 'PUT', claimed.put, headers, options, request.signal, counted?.body);
      if (!upstream.ok) return linkUpstreamFailure(upstream, 'write');
      return relay(upstream, 'PUT');
    } catch (err) {
      if (counted?.exceeded()) return json({ ok: false, error: `This link accepts at most ${cap} bytes.` }, 413);
      return linkFailure(err);
    }
  }

  if (!trustedControlRequest(request, options)) {
    return json({ ok: false, error: 'Missing or incorrect server access token.', reason: 'bad-token' }, 403);
  }

  try {
    if (url.pathname === '/api/s3/list-buckets' && request.method === 'POST') {
      const body = await readJson(request);
      const endpoint = asString(body.endpoint, 2048);
      const region = asString(body.region, 64);
      const accessKeyId = asString(body.accessKeyId, 256);
      const secretAccessKey = asString(body.secretAccessKey, 256);
      if (!endpoint || !region || !accessKeyId || !secretAccessKey) {
        return json({ ok: false, error: 'Endpoint, region, and credentials are required.' }, 400);
      }
      if (typeof body.sessionToken === 'string' && body.sessionToken.length > SESSION_TOKEN_MAX) {
        return json({ ok: false, error: SESSION_TOKEN_TOO_LONG }, 400);
      }
      try {
        assertConnectionEndpoint(endpoint);
      } catch {
        return json({ ok: false, error: 'Invalid S3 endpoint.', reason: 'bad-target' }, 400);
      }
      const checked = checkProxyTarget(endpoint.endsWith('/') ? endpoint : `${endpoint}/`, policyOf(options));
      if (!checked.ok) return json({ ok: false, error: checked.detail, reason: 'bad-target' }, 400);
      const view: SessionView = {
        endpoint: endpoint.replace(/\/+$/, ''),
        region,
        bucket: '',
        pathStyle: true,
        headers: {},
        accessKeyId,
        secretAccessKey,
        sessionToken: asString(body.sessionToken, SESSION_TOKEN_MAX),
      };
      try {
        const names = await client(view, options).listBuckets();
        return json({ ok: true, result: { buckets: names } }, 200);
      } catch (err) {
        const failed = s3Failure(err, 'ListBuckets');
        if (failed) return failed;
        throw err;
      }
    }

    if (url.pathname === '/api/s3/probe' && request.method === 'POST') {
      const body = await readJson(request);
      const built = sessionMaterial(
        { ...body, region: 'us-east-1', accessKeyId: 'probe', secretAccessKey: 'probe' },
        policyOf(options),
      );
      if (!built.ok) return json({ ok: false, error: built.detail, reason: 'bad-target' }, 400);
      return json({
        ok: true,
        result: await probe(built.material.endpoint, built.material.bucket, built.material.pathStyle, options, request.signal),
      }, 200);
    }

    if (url.pathname === `${S3_API_PREFIX}/sessions` && request.method === 'POST') {
      const built = sessionMaterial(await readJson(request), policyOf(options));
      if (!built.ok) return json({ ok: false, error: built.detail, reason: 'bad-target' }, 400);
      await resolveProxyAddresses(new URL(built.material.endpoint), options.lookup, policyOf(options));
      const taken = options.sessionRateLimiter?.take();
      if (taken && !taken.ok) {
        const refused = json({ ok: false, error: 'Too many new sessions on this server right now. Try again in a minute.', reason: 'capacity' }, 429);
        refused.headers.set('retry-after', String(taken.retryAfterSeconds));
        return refused;
      }
      const id = sessions.create(built.material);
      return json({ ok: true, result: { sessionId: id } }, 200);
    }

    const sessionMatch = /^\/api\/s3\/sessions\/([A-Za-z0-9_-]{32,128})(\/.*)?$/.exec(url.pathname);
    if (!sessionMatch) return json({ ok: false, error: 'not found' }, 404);
    const sessionId = sessionMatch[1] ?? '';
    const rest = sessionMatch[2] ?? '';
    if (request.method === 'DELETE' && rest === '') {
      sessions.destroy(sessionId);
      return json({ ok: true, result: { closed: true } }, 200);
    }
    if (rest === '/call' && request.method === 'POST') {
      // Preserve the early unknown-session response without decoding a
      // credential view until the attacker-controlled body is complete.
      if (!sessions.touch(sessionId)) return json({ ok: false, error: 'S3 session expired or unknown.' }, 404);
      const body = await readJson(request);
      const session = sessions.use(sessionId);
      if (!session) return json({ ok: false, error: 'S3 session expired or unknown.' }, 404);
      return await handleCall(session, body, options, sessions, sessionId, request.signal);
    }
    const session = sessions.use(sessionId);
    if (!session) return json({ ok: false, error: 'S3 session expired or unknown.' }, 404);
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
      return relay(upstream, 'PUT');
    }
    return json({ ok: false, error: 'not found' }, 404);
  } catch (err) {
    if (err instanceof BlockedProxyTargetError) return json({ ok: false, error: err.message, reason: 'bad-target' }, 400);
    if (err instanceof SessionStoreCapacityError) return json({ ok: false, error: err.message, reason: 'capacity' }, 503);
    if (err instanceof LinkStoreUnavailableError) return linkStoreFailure(err);
    if (err instanceof SyntaxError) return json({ ok: false, error: 'Request body is not JSON.' }, 400);
    if (err instanceof BadRequestError) return json({ ok: false, error: err.message }, 400);
    if (err instanceof PayloadTooLargeError) return json({ ok: false, error: err.message }, 413);
    const message = err instanceof Error ? err.message : String(err);
    const detail = /Body is too large/.test(message) ? 'The S3 response was larger than Galiot accepts.' : message;
    return json({ ok: false, error: `The Galiot server could not reach the S3 endpoint (502): ${detail}` }, 502);
  }
}
