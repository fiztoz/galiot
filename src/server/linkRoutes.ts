import { presignProxiedUrl } from '../s3/presign.ts';
import { pinnedDispatch } from './engine.ts';
import { isLinkToken, LinkStore, LinkStoreUnavailableError, type LinkRecord } from './links.ts';
import { relayObjectResponse as relay } from './objectResponse.ts';
import { linksOf, policyOf, signer, targetOf, type AppApiOptions } from './apiContext.ts';
import { streamObject } from './objectRoutes.ts';
import { CONTROL_HEADERS, countedBody, json, UPLOAD_CAP_DEFAULT, uploadLength } from './requestBody.ts';
import type { SessionStore, SessionView } from './sessions.ts';
import { forwardRequest } from './upstream.ts';

/**
 * Failure answer for a share or upload link. Its holder is anyone the link
 * reached, so the upstream error (endpoint addresses, DNS names) stays in the
 * server log.
 */
export function linkFailure(err: unknown): Response {
  console.error('Share link request failed:', err);
  return json({ ok: false, error: 'The storage server could not be reached. Try again later.' }, 502);
}

/** The link store (Redis) failed. The cause stays in the server log. */
export function linkStoreFailure(err: unknown): Response {
  console.error('Link store request failed:', err);
  return json({ ok: false, error: new LinkStoreUnavailableError().message, reason: 'links-unavailable' }, 503);
}

/** Transfers this process is streaming for a link, so a revoke can stop them. */
const activeLinkStreams = new Map<string, Set<AbortController>>();

function trackLinkStream(token: string, controller: AbortController): () => void {
  const set = activeLinkStreams.get(token) ?? new Set<AbortController>();
  set.add(controller);
  activeLinkStreams.set(token, set);
  return () => {
    set.delete(controller);
    if (set.size === 0 && activeLinkStreams.get(token) === set) activeLinkStreams.delete(token);
  };
}

function abortLinkStreams(token: string): void {
  const set = activeLinkStreams.get(token);
  if (!set) return;
  activeLinkStreams.delete(token);
  for (const controller of [...set]) controller.abort(new Error('This link was revoked.'));
}

export async function revokeLink(links: LinkStore, token: string): Promise<Response> {
  try {
    const revoked = await links.revoke(token);
    abortLinkStreams(token);
    return json({ ok: true, result: { revoked } }, 200);
  } catch (err) {
    return linkStoreFailure(err);
  }
}

/** Shared part of a link record: the object and how to reach it. */
export function linkTarget(session: SessionView, key: string) {
  return { key, endpoint: session.endpoint, headers: { ...session.headers } };
}

/** A presigned URL for one object. The link record stores this, never the keys. */
export function linkUrl(session: SessionView, key: string, method: 'GET' | 'HEAD' | 'PUT', expiresIn: number): Promise<string> {
  session.signal?.throwIfAborted();
  return presignProxiedUrl(signer(session), targetOf(session), key, method, session.headers, expiresIn);
}

/** Sends a presigned request through the same address checks as signed requests. */
export function sendLink(
  record: LinkRecord,
  method: string,
  url: string,
  headers: Record<string, string>,
  options: AppApiOptions,
  signal: AbortSignal,
  body?: ReadableStream<Uint8Array> | null,
): Promise<Response> {
  const dispatch = pinnedDispatch(options.lookup, options.forward ?? forwardRequest, policyOf(options), new URL(record.endpoint));
  const request = new Request(url, {
    method,
    headers: { ...record.headers, ...headers },
    body: body ?? undefined,
    signal,
    duplex: 'half',
  } as RequestInit);
  return dispatch(request, signal);
}

/**
 * Answer for a link request the storage server refused. The holder gets a
 * fixed message; the upstream body is dropped and only the status is logged.
 */
export function linkUpstreamFailure(upstream: Response, kind: 'read' | 'write', method = 'GET'): Response {
  void upstream.body?.cancel().catch(() => {});
  console.error('Share link upstream answered', upstream.status);
  const status = upstream.status;
  const bodyless = method === 'HEAD' || status === 416;
  const mapped =
    status === 404 ? { code: 404, error: 'This file is no longer available.' }
      : status === 403 ? { code: 403, error: 'The storage server refused this link.' }
        : status === 416 ? { code: 416, error: '' }
          : status === 412 && kind === 'write' ? { code: 412, error: 'The file changed.' }
            : { code: 502, error: 'The storage server could not complete this request. Try again later.' };
  if (bodyless) return new Response(null, { status: mapped.code, headers: { ...CONTROL_HEADERS } });
  return json({ ok: false, error: mapped.error }, mapped.code);
}

/** Wraps a relayed body so the transfer is registered until it ends, is cancelled or is aborted. */
function trackedBody(
  body: ReadableStream<Uint8Array>,
  signal: AbortSignal,
  release: () => void,
  onBytes?: (count: number) => void,
): ReadableStream<Uint8Array> {
  const reader = body.getReader();
  let finished = false;
  const finish = () => {
    if (finished) return false;
    finished = true;
    signal.removeEventListener('abort', onAbort);
    release();
    return true;
  };
  let streamController: ReadableStreamDefaultController<Uint8Array> | undefined;
  function onAbort() {
    if (!finish()) return;
    reader.cancel(signal.reason).catch(() => {});
    streamController?.error(signal.reason);
  }
  return new ReadableStream<Uint8Array>({
    start(controller) {
      streamController = controller;
      if (signal.aborted) onAbort();
      else signal.addEventListener('abort', onAbort, { once: true });
    },
    async pull(controller) {
      try {
        const { done, value } = await reader.read();
        if (finished) return;
        if (done) {
          finish();
          controller.close();
        } else {
          onBytes?.(value.byteLength);
          controller.enqueue(value);
        }
      } catch (err) {
        if (finish()) controller.error(err);
      }
    },
    cancel(reason) {
      finish();
      return reader.cancel(reason);
    },
  });
}

export async function streamLink(request: Request, record: LinkRecord, token: string, options: AppApiOptions): Promise<Response> {
  const headers: Record<string, string> = {};
  const range = request.headers.get('range');
  if (range && /^bytes=\d+-\d*$/.test(range)) headers.range = range;
  // The signature covers the method, so HEAD has its own presigned URL.
  const head = request.method === 'HEAD';
  const controller = new AbortController();
  const release = trackLinkStream(token, controller);
  const signal = AbortSignal.any([request.signal, controller.signal]);
  let upstream: Response;
  try {
    upstream = await sendLink(record, head ? 'HEAD' : 'GET', (head ? record.head : record.get) ?? '', headers, options, signal);
  } catch (err) {
    release();
    throw err;
  }
  if (!upstream.ok && upstream.status !== 304) {
    release();
    return linkUpstreamFailure(upstream, 'read', request.method);
  }
  const response = relay(upstream, request.method, record.key, request.headers.get('sec-fetch-dest'));
  if (!response.body) {
    release();
    return response;
  }
  const metrics = options.metrics;
  const onBytes = metrics && ((count: number) => metrics.addBytes('download', 'link', count));
  return new Response(trackedBody(response.body, signal, release, onBytes), { status: response.status, headers: response.headers });
}

export interface LinkRouteContext {
  options: AppApiOptions;
  sessions: SessionStore;
  /** The operator gate: cutting a link off early needs it, reading or writing one does not. */
  trustedControlRequest: (request: Request) => boolean;
}

/**
 * Share-link and preview-grant routes (`/api/s3/media/:token`, `/api/s3/upload/:token`).
 * Returns null for any other path, so the caller answers it.
 */
export async function handleLinkRoute(request: Request, url: URL, ctx: LinkRouteContext): Promise<Response | null> {
  const { options, sessions } = ctx;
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
      if (!ctx.trustedControlRequest(request)) {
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
      if (!ctx.trustedControlRequest(request)) {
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
      options.metrics?.addBytes('upload', 'link', Number(length.length));
      return relay(upstream, 'PUT');
    } catch (err) {
      if (counted?.exceeded()) return json({ ok: false, error: `This link accepts at most ${cap} bytes.` }, 413);
      return linkFailure(err);
    }
  }
  return null;
}
