import { s3ClientForProfile, type S3Client, type S3Dispatch } from '../s3/client.ts';
import type { CredentialPlaintext, S3ProfileConfig } from '../vault/protocol.ts';
import type { SessionView } from './sessions.ts';
import {
  DEFAULT_PROXY_TARGET_POLICY,
  resolveProxyAddresses,
  type ProxyLookup,
  type ProxyTargetPolicy,
} from './target.ts';
import { forwardRequest } from './upstream.ts';

/**
 * Signs in this process and connects only to addresses checked for this request.
 * The browser never supplies the upstream URL.
 */
export function pinnedDispatch(
  lookup?: ProxyLookup,
  forward = forwardRequest,
  policy: ProxyTargetPolicy = DEFAULT_PROXY_TARGET_POLICY,
  policyTarget?: URL,
): S3Dispatch {
  return async (signed, signal) => {
    signal?.throwIfAborted();
    const url = new URL(signed.url);
    const headers = new Headers(signed.headers);
    const addresses = await resolveProxyAddresses(url, lookup, policy, policyTarget ?? url);
    signal?.throwIfAborted();
    const request = new Request(signed, signal ? { signal } : undefined);
    return forward(url, addresses, request, headers);
  };
}

export function clientForSession(
  session: SessionView,
  lookup?: ProxyLookup,
  forward = forwardRequest,
  allowConditionalPut = false,
  policy: ProxyTargetPolicy = DEFAULT_PROXY_TARGET_POLICY,
  requestSignal?: AbortSignal,
  bindSessionSignal = true,
): S3Client {
  const signals = [bindSessionSignal ? session.signal : undefined, requestSignal]
    .filter((signal): signal is AbortSignal => signal !== undefined);
  const signal = signals.length > 1 ? AbortSignal.any(signals) : signals[0];
  const profile: S3ProfileConfig = {
    endpoint: session.endpoint,
    region: session.region,
    bucket: session.bucket,
    pathStyle: session.pathStyle,
    headers: session.headers,
  };
  const creds: CredentialPlaintext = {
    accessKeyId: session.accessKeyId,
    secretAccessKey: session.secretAccessKey,
    sessionToken: session.sessionToken,
  };
  return s3ClientForProfile(profile, creds, {
    dispatch: pinnedDispatch(lookup, forward, policy, new URL(session.endpoint)),
    signal,
    allowConditionalPut,
    signingKeyCache: session.signingKeys,
  });
}
