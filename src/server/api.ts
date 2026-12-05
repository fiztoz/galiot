import { timingSafeEqual } from 'node:crypto';
import { isIP } from 'node:net';
import { relayObjectResponse as relay } from './objectResponse.ts';
import { readBoundedText } from '../lib/boundedBody.ts';
import { mapLimit } from '../lib/mapLimit.ts';
import { assertConnectionEndpoint } from '../s3/endpoint.ts';
import { AwsClient } from '../lib/aws4fetch.ts';
import { MAX_CUSTOM_HEADER_BYTES, MAX_CUSTOM_HEADERS, parseStoredHeaders } from '../s3/customHeaders.ts';
import { presignGetUrl, presignProxiedUrl, presignPutUrl } from '../s3/presign.ts';
import { assertSafeObjectKey, buildS3Url } from '../s3/url.ts';
import { S3RequestError, type ObjectMeta, type PartInfo, type ProbeResult } from '../s3/client.ts';
import { isStrongETag } from '../s3/clientHeaders.ts';
import { isValidListingToken } from '../s3/listingToken.ts';
import { xmlBlocks, xmlFirst } from '../s3/xml.ts';
import { clientForSession, pinnedDispatch } from './engine.ts';
import { probeEditorWrites } from './editorWriteProbe.ts';
import { isLinkToken, LinkStore, LinkStoreUnavailableError, MemoryLinkBackend, type LinkRecord } from './links.ts';
import {
  S3_ACCESS_TOKEN_HEADER,
  S3_API_PREFIX,
  S3_HEALTH_PATH,
  S3_PROXY_TOKEN_HEADER,
  SERVER_MAX_REQUEST_BODY_BYTES,
} from './protocol.ts';
import { SessionRateLimiter } from './rateLimit.ts';
import { SessionStore, SessionStoreCapacityError, type SessionView } from './sessions.ts';
import {
  BlockedProxyTargetError,
  DEFAULT_PROXY_TARGET_POLICY,
  resolveProxyAddresses,
  type ProxyLookup,
  type ProxyTargetPolicy,
} from './target.ts';
import { checkProxyTarget, isLoopbackHost } from './proxy.ts';
import { forwardRequest } from './upstream.ts';

const JSON_LIMIT = 1_000_000;
/** AWS CopyObject limit; above it the copy must go through UploadPartCopy. */
const COPY_SINGLE_LIMIT = 5 * 1024 ** 3;
const COPY_PART_SIZE = 512 * 1024 ** 2;
/** Concurrent UploadPartCopy calls for one object. */
const COPY_PART_CONCURRENCY = 4;
/** Concurrent destination existence checks before a folder copy writes anything. */
const TREE_PREFLIGHT_CONCURRENCY = 8;
/** Concurrent objects copied by one folder copy. */
const TREE_COPY_CONCURRENCY = 4;
const MAX_TREE_ENTRIES = 10_000;
const SHARE_MIN_SECONDS = 60;
const SHARE_MAX_SECONDS = 7 * 24 * 3600;
/** One reachability attempt against the endpoint, so a stalled gateway cannot hold a probe open. */
const REACH_TIMEOUT_MS = 15_000;
/** Budget for removing one interrupted multipart upload after its copy stopped. */
const MULTIPART_ABORT_TIMEOUT_MS = 10_000;
const SESSION_TOKEN_MAX = 4096;
const SESSION_TOKEN_TOO_LONG = 'Session token is longer than 4096 characters.';
const UPLOAD_CAP_DEFAULT = 100 * 1024 * 1024;
export const UPLOAD_CAP_MAX = SERVER_MAX_REQUEST_BODY_BYTES;

export interface AppApiOptions {
  expectedToken: string | null;
  open?: boolean;
  listenerPort?: number;
  listenerHost?: string;
  publicOrigins?: readonly string[];
  lookup?: ProxyLookup;
  targetPolicy?: ProxyTargetPolicy;
  forward?: typeof forwardRequest;
  sessions?: SessionStore;
  /** Limits how fast new sessions open. Unset means no limit. */
  sessionRateLimiter?: SessionRateLimiter;
  /** Share and upload links. Memory by default; Redis to share them across replicas. */
  links?: LinkStore;
  /** Time limit for one reachability attempt in a probe. Defaults to 15 seconds. */
  reachTimeoutMs?: number;
}

function storeOf(options: AppApiOptions): SessionStore {
  return options.sessions ?? defaultStore;
}

function linksOf(options: AppApiOptions): LinkStore {
  return options.links ?? defaultLinks;
}

function policyOf(options: AppApiOptions): ProxyTargetPolicy {
  return options.targetPolicy ?? DEFAULT_PROXY_TARGET_POLICY;
}

const defaultStore = new SessionStore();
const defaultLinks = new LinkStore(new MemoryLinkBackend());

/** Caller mistake, not an upstream failure. Surfaced as 400, not 502. */
class BadRequestError extends Error {}

/** A control request body over the JSON limit. Surfaced as 413. */
class PayloadTooLargeError extends Error {}

/** Headers for every control answer: data only, never rendered or framed. */
const CONTROL_HEADERS = {
  'cache-control': 'no-store',
  'x-content-type-options': 'nosniff',
  'content-security-policy': "default-src 'none'; frame-ancestors 'none'",
} as const;

function json(payload: unknown, status: number): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'content-type': 'application/json', ...CONTROL_HEADERS },
  });
}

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

/**
 * Failure answer for a share or upload link. Its holder is anyone the link
 * reached, so the upstream error (endpoint addresses, DNS names) stays in the
 * server log.
 */
function linkFailure(err: unknown): Response {
  console.error('Share link request failed:', err);
  return json({ ok: false, error: 'The storage server could not be reached. Try again later.' }, 502);
}

/** The link store (Redis) failed. The cause stays in the server log. */
function linkStoreFailure(err: unknown): Response {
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

async function revokeLink(links: LinkStore, token: string): Promise<Response> {
  try {
    const revoked = await links.revoke(token);
    abortLinkStreams(token);
    return json({ ok: true, result: { revoked } }, 200);
  } catch (err) {
    return linkStoreFailure(err);
  }
}

/** Shared part of a link record: the object and how to reach it. */
function linkTarget(session: SessionView, key: string) {
  return { key, endpoint: session.endpoint, headers: { ...session.headers } };
}

/** A presigned URL for one object. The link record stores this, never the keys. */
function linkUrl(session: SessionView, key: string, method: 'GET' | 'HEAD' | 'PUT', expiresIn: number): Promise<string> {
  session.signal?.throwIfAborted();
  return presignProxiedUrl(signer(session), targetOf(session), key, method, session.headers, expiresIn);
}

/** Sends a presigned request through the same address checks as signed requests. */
function sendLink(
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
function linkUpstreamFailure(upstream: Response, kind: 'read' | 'write', method = 'GET'): Response {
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

async function streamLink(request: Request, record: LinkRecord, token: string, options: AppApiOptions): Promise<Response> {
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

function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function asString(value: unknown, max = 2048): string | undefined {
  if (typeof value !== 'string') return undefined;
  if (value.length > max) return undefined;
  return value;
}

function requireString(value: unknown, name: string, max = 2048): string {
  const text = asString(value, max);
  if (!text) throw new BadRequestError(`${name} is required.`);
  return text;
}

function grantKey(value: unknown, name = 'key'): string {
  const key = requireString(value, name, 1024);
  try {
    assertSafeObjectKey(key);
  } catch {
    throw new BadRequestError(`${name}: this object key cannot be represented exactly by the S3 transport.`);
  }
  return key;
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

async function readJson(request: Request): Promise<Record<string, unknown>> {
  if (request.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase() !== 'application/json') {
    throw new BadRequestError('Control requests require application/json.');
  }
  let text: string;
  try {
    text = await readBoundedText(request, JSON_LIMIT);
  } catch (error) {
    if (error instanceof Error && /^Body is too large/.test(error.message)) {
      throw new PayloadTooLargeError('Control requests must be at most 1 MB.');
    }
    throw error;
  }
  if (!text) return {};
  const parsed = JSON.parse(text) as unknown;
  return asRecord(parsed);
}

/**
 * Counts streamed bytes against a write grant's cap. A declared Content-Length
 * is checked up front; this is the defence against a body that lies about it.
 */
function countedBody(
  body: ReadableStream<Uint8Array>,
  max: number,
): { body: ReadableStream<Uint8Array>; exceeded: () => boolean } {
  let total = 0;
  let over = false;
  const reader = body.getReader();
  const stream = new ReadableStream<Uint8Array>({
    async pull(controller) {
      const { done, value } = await reader.read();
      if (done) {
        controller.close();
        return;
      }
      total += value.byteLength;
      if (total > max) {
        over = true;
        controller.error(new Error('Upload exceeds the grant cap.'));
        await reader.cancel().catch(() => undefined);
        return;
      }
      controller.enqueue(value);
    },
    cancel() {
      return reader.cancel();
    },
  });
  return { body: stream, exceeded: () => over };
}

/** A client-supplied Content-MD5 is forwarded so S3 checks the bytes it receives. */
function contentMd5Header(request: Request): Record<string, string> {
  const digest = request.headers.get('content-md5');
  return digest && /^[A-Za-z0-9+/]{22}==$/.test(digest) ? { 'content-md5': digest } : {};
}

function uploadLength(request: Request): { ok: true; length: string } | { ok: false; status: 411 | 400 } {
  const length = request.headers.get('content-length');
  if (length === null) return { ok: false, status: 411 };
  if (!/^(0|[1-9]\d*)$/.test(length) || !Number.isSafeInteger(Number(length))) return { ok: false, status: 400 };
  return { ok: true, length };
}

function client(
  session: SessionView,
  options: AppApiOptions,
  allowConditionalPut = false,
  requestSignal?: AbortSignal,
  bindSessionSignal = true,
) {
  return clientForSession(
    session,
    options.lookup,
    options.forward ?? forwardRequest,
    allowConditionalPut,
    policyOf(options),
    requestSignal,
    bindSessionSignal,
  );
}

function signer(session: SessionView): AwsClient {
  return new AwsClient({
    accessKeyId: session.accessKeyId,
    secretAccessKey: session.secretAccessKey,
    sessionToken: session.sessionToken,
    region: session.region,
    service: 's3',
    signingKeyCache: session.signingKeys,
  });
}

function targetOf(session: SessionView) {
  return { endpoint: session.endpoint, bucket: session.bucket, pathStyle: session.pathStyle };
}

async function reach(
  endpoint: string,
  bucket: string,
  pathStyle: boolean,
  options: AppApiOptions,
  signal?: AbortSignal,
): Promise<{ reachable: boolean; url: string; error?: string }> {
  const url = buildS3Url({ endpoint, bucket, pathStyle });
  try {
    const addresses = await resolveProxyAddresses(url, options.lookup, policyOf(options), new URL(endpoint));
    const timeout = AbortSignal.timeout(options.reachTimeoutMs ?? REACH_TIMEOUT_MS);
    const request = new Request(url, { method: 'GET', signal: signal ? AbortSignal.any([signal, timeout]) : timeout });
    const response = await (options.forward ?? forwardRequest)(url, addresses, request, request.headers);
    await response.body?.cancel().catch(() => undefined);
    return { reachable: true, url: url.toString() };
  } catch (err) {
    if (err instanceof BlockedProxyTargetError) throw err;
    return {
      reachable: false,
      url: url.toString(),
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

async function probe(
  endpoint: string,
  bucket: string,
  pathStyle: boolean,
  options: AppApiOptions,
  signal?: AbortSignal,
): Promise<ProbeResult> {
  const current = await reach(endpoint, bucket, pathStyle, options, signal);
  const alternateUrl = buildS3Url({ endpoint, bucket, pathStyle: !pathStyle }).toString();
  if (current.reachable) return { ...current, alternateReachable: false, alternateUrl };
  const alternate = await reach(endpoint, bucket, !pathStyle, options, signal);
  return { ...current, alternateReachable: alternate.reachable, alternateUrl };
}

function s3Failure(err: unknown, operation: string): Response | null {
  if (!(err instanceof S3RequestError)) return null;
  return json({
    ok: false,
    error: err.message,
    status: err.status,
    code: err.code,
    unsupported: err.unsupported,
    operation,
  }, 200);
}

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
  try {
    switch (op) {
      case 'list': {
        if (body.continuationToken !== undefined && !isValidListingToken(body.continuationToken)) {
          throw new BadRequestError('Invalid listing continuation token.');
        }
        if (body.maxKeys !== undefined &&
            (typeof body.maxKeys !== 'number' || !Number.isInteger(body.maxKeys) || body.maxKeys < 1 || body.maxKeys > 1000)) {
          throw new BadRequestError('maxKeys must be an integer from 1 to 1000.');
        }
        const result = await s3.listObjects(asString(body.prefix, 1024), {
          delimiter: asString(body.delimiter, 8),
          maxKeys: body.maxKeys,
          continuationToken: body.continuationToken as string | undefined,
        });
        if (!s3.supportsCondition('put')) void verify();
        return json({ ok: true, result }, 200);
      }
      case 'delete': {
        const keys = body.keys;
        if (!Array.isArray(keys) || !keys.every((key): key is string =>
          typeof key === 'string' && key.length > 0 && new TextEncoder().encode(key).length <= 1024)) {
          throw new BadRequestError('Every delete entry must be a valid object key.');
        }
        const result = await s3.deleteObjects(keys);
        session.signal?.throwIfAborted();
        return json({ ok: true, result }, 200);
      }
      case 'putText': {
        // The app's editor saves through PUT /sessions/:id/object. This op
        // serves tooling (scripts/server-minio-test.ts) and is bounded by the
        // control-request JSON limit.
        const key = grantKey(body.key);
        const text = asString(body.body, JSON_LIMIT);
        if (text === undefined || new TextEncoder().encode(text).byteLength > JSON_LIMIT) {
          throw new BadRequestError('Text must fit in a 1 MB control request; larger saves use the streamed object PUT.');
        }
        return json({ ok: true, result: await s3.putObject(key, text, asString(body.contentType, 256)) }, 200);
      }
      case 'createMultipart':
        return json({
          ok: true,
          result: { uploadId: await s3.createMultipartUpload(grantKey(body.key), asString(body.contentType, 256)) },
        }, 200);
      case 'completeMultipart': {
        // A dropped entry would complete a silently truncated object, so any
        // malformed part rejects the whole request.
        if (!Array.isArray(body.parts) || body.parts.length === 0 || body.parts.length > 10_000) {
          throw new BadRequestError('Multipart completion needs 1–10000 parts.');
        }
        const parts = body.parts.map((part): PartInfo => {
          const row = asRecord(part);
          const partNumber = row.PartNumber ?? row.partNumber;
          const eTag = row.ETag ?? row.eTag;
          if (!Number.isInteger(partNumber) || (partNumber as number) < 1 || (partNumber as number) > 10_000 ||
              typeof eTag !== 'string' || !eTag || eTag.length > 1024) {
            throw new BadRequestError('Every multipart part needs a part number and an ETag.');
          }
          return { PartNumber: partNumber as number, ETag: eTag };
        });
        await s3.completeMultipartUpload(grantKey(body.key), requireString(body.uploadId, 'uploadId'), parts);
        return json({ ok: true, result: { completed: true } }, 200);
      }
      case 'abortMultipart':
        await s3.abortMultipartUpload(grantKey(body.key), requireString(body.uploadId, 'uploadId'));
        return json({ ok: true, result: { aborted: true } }, 200);
      case 'listParts': {
        const key = grantKey(body.key);
        const uploadId = requireString(body.uploadId, 'uploadId');
        // ListParts returns at most 1000 parts per page; an upload may have 10000.
        const parts: { partNumber: number; eTag: string; size: number }[] = [];
        let marker: string | undefined;
        for (let page = 0; page < 10; page++) {
          const res = await s3.send(s3.objectUrl(key, marker ? { uploadId, 'part-number-marker': marker } : { uploadId }));
          if (!res.ok) {
            const text = await readBoundedText(res, 64 * 1024);
            return json({ ok: false, error: text || res.statusText, status: res.status, code: xmlFirst(text, 'Code') ?? `HTTP ${res.status}` }, 200);
          }
          const text = await readBoundedText(res, 8 * 1024 * 1024);
          for (const block of xmlBlocks(text, 'Part')) {
            parts.push({
              partNumber: parseInt(xmlFirst(block, 'PartNumber') ?? '0', 10),
              eTag: xmlFirst(block, 'ETag') ?? '',
              size: parseInt(xmlFirst(block, 'Size') ?? '0', 10),
            });
          }
          const next = xmlFirst(text, 'NextPartNumberMarker') ?? undefined;
          if (xmlFirst(text, 'IsTruncated') !== 'true' || !next || next === marker) break;
          marker = next;
        }
        return json({ ok: true, result: { parts } }, 200);
      }
      case 'head':
        return json({ ok: true, result: await s3.headObject(grantKey(body.key)) }, 200);
      case 'editorWriteSupport': {
        const check = s3.supportsCondition('put') ? { verified: true } : await verify();
        session.signal?.throwIfAborted();
        return json({ ok: true, result: { conditionalPut: check?.verified === true, issue: check?.issue } }, 200);
      }
      case 'listVersions':
        return json({ ok: true, result: await s3.listVersions(grantKey(body.key)) }, 200);
      case 'deleteVersion':
        await s3.deleteVersion(grantKey(body.key), requireString(body.versionId, 'versionId', 1024));
        return json({ ok: true, result: { deleted: true } }, 200);
      case 'restoreVersion': {
        // Restoring is a server-side copy of the old version onto the same key:
        // it becomes the new latest version, and nothing is overwritten lossily.
        const key = grantKey(body.key);
        const versionId = requireString(body.versionId, 'versionId', 1024);
        const meta = await s3.headObject(key, versionId);
        if (!Number.isSafeInteger(meta.contentLength) || meta.contentLength < 0 || meta.contentLength > 10000 * COPY_SINGLE_LIMIT) {
          throw new BadRequestError('Invalid object size for S3 copy.');
        }
        if (meta.contentLength > COPY_SINGLE_LIMIT) {
          // CopyObject stops at 5 GiB. Restore overwrites the current version
          // by design, so the multipart copy carries no If-None-Match.
          // Same pinning rule as copyOne: an immutable version, or a strong
          // ETag with verified copy-source preconditions.
          const eTag = isStrongETag(meta.eTag) ? meta.eTag : undefined;
          const immutableVersion = versionId !== 'null';
          if (!eTag && !immutableVersion) {
            throw new BadRequestError(`Cannot safely restore ${key}: the provider did not return a strong ETag.`);
          }
          if (!immutableVersion && !s3.supportsCondition('copy')) {
            throw new BadRequestError('A multipart copy requires a pinned version or verified copy-source preconditions.');
          }
          await multipartCopy(s3, cleanup, { key, versionId, eTag }, key, meta);
        } else {
          await s3.copyObject(key, key, versionId);
        }
        return json({ ok: true, result: { restored: true } }, 200);
      }
      case 'listTree':
        return json({
          ok: true,
          result: { objects: await listTreeObjects(s3, asString(body.prefix, 1024) ?? '') },
        }, 200);
      case 'restore':
        await s3.restoreObject(grantKey(body.key), Math.max(1, Math.trunc(numberOr(body.days, 1))));
        return json({ ok: true, result: { requested: true } }, 200);
      case 'search': {
        const needle = requireString(body.query, 'query', 256);
        return json({
          ok: true,
          result: await s3.searchKeys(needle, { prefix: asString(body.prefix, 1024) }),
        }, 200);
      }
      case 'createFolder': {
        const key = grantKey(body.key);
        if (!key.endsWith('/')) throw new BadRequestError('A folder key must end with /.');
        await s3.putObject(key, '');
        return json({ ok: true, result: { created: true } }, 200);
      }
      case 'copy': {
        const result = await copyTree(
          s3,
          cleanup,
          grantKey(body.sourceKey, 'sourceKey'),
          grantKey(body.destKey, 'destKey'),
        );
        return json({ ok: true, result: { copied: result.length } }, 200);
      }
      case 'rename': {
        const sourceKey = grantKey(body.sourceKey, 'sourceKey');
        const destKey = grantKey(body.destKey, 'destKey');
        const copied = await copyTree(s3, cleanup, sourceKey, destKey, true);
        session.signal?.throwIfAborted();
        return json({ ok: false, error: `Copied ${copied.length} objects. All sources were retained. ` +
          'Automatic deletion is unsafe because no immutable precondition identifies the exact source revision. ' +
          'Review each source before removing it explicitly.' }, 200);
      }
      case 'share': {
        // The link outlives the session and the vault lock by design, so it
        // holds presigned URLs for this one object, not the session's keys.
        const key = grantKey(body.key);
        const expiresIn = shareSeconds(body.expiresIn);
        if (!sessions.noteLinkCreated(sessionId)) return linkQuota();
        const token = await linksOf(options).create({
          kind: 'read',
          ...linkTarget(session, key),
          get: await linkUrl(session, key, 'GET', expiresIn),
          head: await linkUrl(session, key, 'HEAD', expiresIn),
        }, expiresIn * 1000);
        return json({ ok: true, result: { url: `/api/s3/media/${token}`, expiresIn } }, 200);
      }
      case 'shareWrite': {
        const key = grantKey(body.key);
        const expiresIn = shareSeconds(body.expiresIn);
        const maxBytes = Math.min(UPLOAD_CAP_MAX, Math.max(1, numberOr(body.maxBytes, UPLOAD_CAP_DEFAULT)));
        if (!sessions.noteLinkCreated(sessionId)) return linkQuota();
        const token = await linksOf(options).create({
          kind: 'write',
          ...linkTarget(session, key),
          put: await linkUrl(session, key, 'PUT', expiresIn),
          maxBytes,
        }, expiresIn * 1000);
        return json({ ok: true, result: { url: `/api/s3/upload/${token}`, expiresIn, maxBytes } }, 200);
      }
      case 'presignGet': {
        session.signal?.throwIfAborted();
        const url = await presignGetUrl(
          signer(session),
          targetOf(session),
          grantKey(body.key),
          presignExpiry(body.expiresIn),
        );
        session.signal?.throwIfAborted();
        return json({
          ok: true,
          result: { url },
        }, 200);
      }
      case 'presignPut': {
        session.signal?.throwIfAborted();
        const url = await presignPutUrl(
          signer(session),
          targetOf(session),
          grantKey(body.key),
          body.contentType === undefined ? undefined : requireString(body.contentType, 'contentType', 256),
          presignExpiry(body.expiresIn),
        );
        session.signal?.throwIfAborted();
        return json({
          ok: true,
          result: { url },
        }, 200);
      }
      case 'media': {
        const key = grantKey(body.key);
        // Preview grants are session-bound: they die with the session and can
        // be handed back early by the preview itself (op mediaRevoke).
        const token = sessions.mintMedia(sessionId, key, { versionId: asString(body.versionId, 1024) });
        if (!token) return json({ ok: false, error: 'S3 session expired or unknown.' }, 404);
        return json({ ok: true, result: { url: `/api/s3/media/${token}` } }, 200);
      }
      case 'mediaRevoke': {
        const token = requireString(body.token, 'token', 128);
        return json({ ok: true, result: { revoked: sessions.revokeMediaForSession(sessionId, token) } }, 200);
      }
      case 'probe':
        return json({ ok: true, result: await probe(session.endpoint, session.bucket, session.pathStyle, options, requestSignal) }, 200);
      default:
        return json({ ok: false, error: 'Unknown S3 operation.' }, 400);
    }
  } catch (err) {
    if (session.signal?.aborted) return json({ ok: false, error: 'S3 session expired or unknown.' }, 404);
    const failed = s3Failure(err, op ?? 's3');
    if (failed) return failed;
    throw err;
  }
}

/** Answer when one session has used its allowance of share and upload links. */
function linkQuota(): Response {
  return json({ ok: false, error: 'This session has created its limit of share and upload links. Open a new session to create more.', reason: 'capacity' }, 503);
}

function numberOr(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

/** Link lifetime: 1 minute to 7 days, in whole seconds (it is also the presigned expiry). */
function shareSeconds(value: unknown): number {
  return Math.trunc(Math.min(SHARE_MAX_SECONDS, Math.max(SHARE_MIN_SECONDS, numberOr(value, 3600))));
}

/** SigV4 presigned URLs accept 1 second to 7 days, in whole seconds. */
function presignExpiry(value: unknown): number {
  return Math.min(SHARE_MAX_SECONDS, Math.max(1, Math.trunc(numberOr(value, 3600))));
}

/** Every object under a prefix, capped so one walk cannot run away on a huge bucket. */
async function listTreeObjects(
  s3: ReturnType<typeof client>,
  prefix: string,
): Promise<{ key: string; size: number; storageClass: string | null }[]> {
  const objects: { key: string; size: number; storageClass: string | null }[] = [];
  const seenTokens = new Set<string>();
  let continuationToken: string | undefined;
  do {
    const page = await s3.listObjects(prefix, { maxKeys: 1000, continuationToken });
    for (const object of page.objects) {
      objects.push({ key: object.key, size: object.size, storageClass: object.storageClass });
      if (objects.length > MAX_TREE_ENTRIES) {
        throw new BadRequestError(`This folder has more than ${MAX_TREE_ENTRIES} objects. Work on it in smaller parts.`);
      }
    }
    continuationToken = page.isTruncated ? page.nextContinuationToken : undefined;
    if (page.isTruncated) {
      if (!continuationToken || seenTokens.has(continuationToken) || seenTokens.size >= MAX_TREE_ENTRIES) {
        throw new BadRequestError('The provider did not return a complete folder listing.');
      }
      seenTokens.add(continuationToken);
    }
  } while (continuationToken);
  return objects;
}

/** One object, copied inside S3. Large objects use multipart copy, never the browser. */
async function copyOne(
  s3: ReturnType<typeof client>,
  cleanup: ReturnType<typeof client>,
  sourceKey: string,
  destKey: string,
  moving: boolean,
) {
  const meta = await s3.headObject(sourceKey);
  const eTag = isStrongETag(meta.eTag) ? meta.eTag : undefined;
  const versionId = meta.versionId || undefined;
  const source = { key: sourceKey, eTag: meta.eTag, versioned: meta.versionId !== null };
  const immutableVersion = versionId !== undefined && versionId !== 'null';
  if (!Number.isSafeInteger(meta.contentLength) || meta.contentLength < 0 || meta.contentLength > 10000 * COPY_SINGLE_LIMIT) {
    throw new BadRequestError('Invalid object size for S3 copy.');
  }
  const multipart = meta.contentLength > COPY_SINGLE_LIMIT;
  const destinationCondition = multipart ? 'multipart-create' : 'copy-create';
  if (!s3.supportsCondition(destinationCondition)) {
    throw new BadRequestError(`Overwrite protection (${destinationCondition}) has not been verified for this bucket.`);
  }
  if (!eTag && (moving || (multipart && !immutableVersion))) {
    throw new BadRequestError(`Cannot safely copy ${sourceKey}: the provider did not return a strong ETag.`);
  }
  if (!multipart) {
    await s3.copyObject(sourceKey, destKey, versionId, eTag, '*');
    return source;
  }
  if (!immutableVersion && !s3.supportsCondition('copy')) {
    throw new BadRequestError('A multipart copy requires a pinned version or verified copy-source preconditions.');
  }
  await multipartCopy(s3, cleanup, { key: sourceKey, versionId, eTag }, destKey, meta, '*');
  return source;
}

/** Headers a CopyObject would keep but UploadPartCopy drops. Storage class is not carried, as for a single copy. */
function copiedContentHeaders(meta: ObjectMeta): Record<string, string> {
  const headers: Record<string, string> = { ...meta.metadata };
  if (meta.cacheControl) headers['cache-control'] = meta.cacheControl;
  if (meta.contentDisposition) headers['content-disposition'] = meta.contentDisposition;
  if (meta.contentEncoding) headers['content-encoding'] = meta.contentEncoding;
  if (meta.contentLanguage) headers['content-language'] = meta.contentLanguage;
  if (meta.expires) headers.expires = meta.expires;
  return headers;
}

/** UploadPartCopy over the whole source, finished or aborted as one unit. */
async function multipartCopy(
  s3: ReturnType<typeof client>,
  cleanup: ReturnType<typeof client>,
  source: { key: string; versionId?: string; eTag?: string },
  destKey: string,
  meta: ObjectMeta,
  ifNoneMatch?: '*',
): Promise<void> {
  const uploadId = await s3.createMultipartUpload(destKey, meta.contentType, copiedContentHeaders(meta));
  const parts: PartInfo[] = [];
  try {
    const partSize = Math.max(COPY_PART_SIZE, Math.ceil(meta.contentLength / 10000));
    const ranges: { partNumber: number; start: number; end: number }[] = [];
    for (let start = 0; start < meta.contentLength; start += partSize) {
      ranges.push({ partNumber: ranges.length + 1, start, end: Math.min(start + partSize, meta.contentLength) - 1 });
    }
    await mapLimit(ranges, COPY_PART_CONCURRENCY, async ({ partNumber, start, end }) => {
      const partTag = await s3.copyPart(source.key, destKey, uploadId, partNumber, start, end, source.eTag, source.versionId);
      parts.push({ PartNumber: partNumber, ETag: partTag });
    });
    // Parts finish in any order; S3 requires the completion list in part order.
    parts.sort((a, b) => a.PartNumber - b.PartNumber);
    await s3.completeMultipartUpload(destKey, uploadId, parts, ifNoneMatch);
  } catch (error) {
    // Best effort, on a client that an aborted request or closed session cannot
    // cancel, so a stopped copy does not leave billable parts in the bucket.
    await cleanup.send(cleanup.objectUrl(destKey, { uploadId }), {
      method: 'DELETE',
      signal: AbortSignal.timeout(MULTIPART_ABORT_TIMEOUT_MS),
    }).then(res => res.body?.cancel()).catch(() => {});
    throw error;
  }
}

async function copyTree(
  s3: ReturnType<typeof client>,
  cleanup: ReturnType<typeof client>,
  sourceKey: string,
  destKey: string,
  moving = false,
): Promise<{ key: string; eTag: string; versioned: boolean }[]> {
  const folder = sourceKey.endsWith('/');
  if (!destKey) throw new BadRequestError('destKey is required.');
  if (folder && !destKey.endsWith('/')) throw new BadRequestError('A folder destination must end with /.');
  if (sourceKey === destKey || (folder && destKey.startsWith(sourceKey))) {
    throw new BadRequestError('Source and destination overlap.');
  }
  if (moving && !s3.supportsCondition('move')) {
    throw new BadRequestError('Conditional moves have not been verified for this bucket. Use Copy to retain the source.');
  }
  const keys = folder ? (await listTreeObjects(s3, sourceKey)).map(row => row.key) : [sourceKey];
  const sources = new Set(keys);
  const mapping = keys.map(key => {
    if (!key.startsWith(sourceKey)) throw new BadRequestError('The provider listed a key outside the source prefix.');
    const destination = destKey + key.slice(sourceKey.length);
    if (sources.has(destination)) throw new BadRequestError('Source and destination object keys overlap.');
    // Validate every request path before the first mutation.
    s3.objectUrl(key);
    s3.objectUrl(destination);
    return { key, destination };
  });
  // Catch existing collisions across the folder before creating any copies.
  // The condition on each final write also covers changes after these reads.
  // The first existing destination stops the checks that have not started.
  if (folder) {
    await mapLimit(mapping, TREE_PREFLIGHT_CONCURRENCY, async ({ destination }) => {
      try {
        await s3.headObject(destination);
      } catch (error) {
        if (error instanceof S3RequestError && error.status === 404) return;
        throw error;
      }
      throw new S3RequestError('CopyObject', 409, 'DestinationExists', `"${destination}" already exists. Choose a different destination.`);
    });
  }
  const copied: Awaited<ReturnType<typeof copyOne>>[] = [];
  let failedDestination: string | undefined;
  try {
    await mapLimit(mapping, TREE_COPY_CONCURRENCY, async ({ key, destination }) => {
      try {
        copied.push(await copyOne(s3, cleanup, key, destination, moving));
      } catch (error) {
        failedDestination ??= destination;
        throw error;
      }
    });
  } catch (error) {
    // Copies in flight when the first failure arrived have settled by now, so the count is final.
    if (error instanceof S3RequestError && (error.status === 409 || error.status === 412 ||
        error.code === 'PreconditionFailed' || error.code === 'ConditionalRequestConflict')) {
      throw new S3RequestError(error.operation, 409, error.code,
        `Copy to "${failedDestination}" stopped because the destination exists or a revision changed. ` +
        `Copied ${copied.length} of ${mapping.length}. All sources were retained. Refresh and choose an unused destination.`);
    }
    throw error;
  }
  return copied;
}

/** Strict bound on headers arriving over the API; stored rows are screened more leniently. */
function customHeadersWithinCaps(raw: unknown): boolean {
  let candidate: unknown = raw;
  if (typeof raw === 'string') {
    if (raw.length > MAX_CUSTOM_HEADER_BYTES) return false;
    try {
      candidate = JSON.parse(raw);
    } catch {
      return true;
    }
  }
  if (candidate === null || typeof candidate !== 'object' || Array.isArray(candidate)) return true;
  const entries = Object.entries(candidate as Record<string, unknown>);
  if (entries.length > MAX_CUSTOM_HEADERS) return false;
  const encoder = new TextEncoder();
  let bytes = 0;
  for (const [name, value] of entries) {
    bytes += encoder.encode(name).length;
    if (typeof value === 'string') bytes += encoder.encode(value).length;
    if (bytes > MAX_CUSTOM_HEADER_BYTES) return false;
  }
  return true;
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
