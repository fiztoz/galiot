import { AwsClient } from '../lib/aws4fetch.ts';
import { S3RequestError, type ProbeResult } from '../s3/client.ts';
import { buildS3Url } from '../s3/url.ts';
import { clientForSession } from './engine.ts';
import { LinkStore, MemoryLinkBackend } from './links.ts';
import type { ServerMetrics } from './metrics.ts';
import { SessionRateLimiter } from './rateLimit.ts';
import { SessionStore, type SessionView } from './sessions.ts';
import {
  BlockedProxyTargetError,
  DEFAULT_PROXY_TARGET_POLICY,
  resolveProxyAddresses,
  type ProxyLookup,
  type ProxyTargetPolicy,
} from './target.ts';
import { json } from './requestBody.ts';
import { forwardRequest } from './upstream.ts';

/** One reachability attempt against the endpoint, so a stalled gateway cannot hold a probe open. */
const REACH_TIMEOUT_MS = 15_000;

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
  /** Usage totals for the operator's Prometheus. Unset means nothing is counted. */
  metrics?: ServerMetrics;
  /** Time limit for one reachability attempt in a probe. Defaults to 15 seconds. */
  reachTimeoutMs?: number;
}

export function storeOf(options: AppApiOptions): SessionStore {
  return options.sessions ?? defaultStore;
}

export function linksOf(options: AppApiOptions): LinkStore {
  return options.links ?? defaultLinks;
}

export function policyOf(options: AppApiOptions): ProxyTargetPolicy {
  return options.targetPolicy ?? DEFAULT_PROXY_TARGET_POLICY;
}

const defaultStore = new SessionStore();
const defaultLinks = new LinkStore(new MemoryLinkBackend());

export function client(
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

/** What every `/call` operation group receives besides the session and the request body. */
export interface CallContext {
  options: AppApiOptions;
  sessions: SessionStore;
  sessionId: string;
  requestSignal: AbortSignal | undefined;
  /** Bound to the session and request signals: a disconnect stops its calls. */
  s3: ReturnType<typeof client>;
  /** Bound to neither: used only to abort a multipart upload that a copy left behind. */
  cleanup: ReturnType<typeof client>;
  verify: () => ReturnType<SessionStore['startEditorWriteCheck']>;
}

export function signer(session: SessionView): AwsClient {
  return new AwsClient({
    accessKeyId: session.accessKeyId,
    secretAccessKey: session.secretAccessKey,
    sessionToken: session.sessionToken,
    region: session.region,
    service: 's3',
    signingKeyCache: session.signingKeys,
  });
}

export function targetOf(session: SessionView) {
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

export async function probe(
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

export function s3Failure(err: unknown, operation: string): Response | null {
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
