import { presignProxiedUrl } from '../s3/presign.ts';
import { pinnedDispatch } from './engine.ts';
import { LinkStore, LinkStoreUnavailableError, type LinkRecord } from './links.ts';
import { relayObjectResponse as relay } from './objectResponse.ts';
import { policyOf, signer, targetOf, type AppApiOptions } from './apiContext.ts';
import { CONTROL_HEADERS, json } from './requestBody.ts';
import type { SessionView } from './sessions.ts';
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
function trackedBody(body: ReadableStream<Uint8Array>, signal: AbortSignal, release: () => void): ReadableStream<Uint8Array> {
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
  return new Response(trackedBody(response.body, signal, release), { status: response.status, headers: response.headers });
}
