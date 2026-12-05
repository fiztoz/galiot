/**
 * Custom request headers for a connection.
 *
 * Some S3-compatible gateways and reverse proxies need an extra header on every
 * request — a tenant id, a routing hint, a tracing tag. This module is the only
 * place that decides which headers a connection may add, and it is enforced on
 * the way in (the dialog, the repository) *and* on the way out (the client, the
 * signer), because the stored value is cleartext in the database and an older
 * row could contain anything.
 *
 * Four classes of header are refused:
 *
 *  1. Browser-forbidden names. `fetch` silently drops these, so accepting them
 *     would produce a setting that looks saved and does nothing — the worst
 *     kind of bug to debug against a live endpoint.
 *  2. SigV4 inputs. `authorization`, `x-amz-date`, `x-amz-content-sha256` and
 *     friends are computed per request and hashed into the signature. Letting a
 *     stored value override one desynchronises the signature from the request
 *     that is actually sent, which every server answers as
 *     `403 SignatureDoesNotMatch`.
 *  3. Credential-looking names. Custom headers are stored in cleartext (see
 *     `profiles.custom_headers`), so a header whose name says "token" or
 *     "api-key" would be a secret sitting readable in IndexedDB/OPFS. Refusing
 *     the name keeps that mistake from being made silently; a gateway that
 *     genuinely authenticates by header needs the encrypted-store design instead.
 *
 *  4. S3 headers that change what a request does to an object (permissions,
 *     locks, redirects, copy semantics, preconditions, integrity values). They
 *     would apply to every write on the connection, so each one is refused by
 *     name. A smaller group (server-side encryption, storage class, tagging)
 *     stays allowed because a bucket policy can require it; those are listed by
 *     `storageAffectingHeaders` so an import can ask before keeping them.
 *
 * Values are checked for CR/LF/NUL so a stored header cannot smuggle a second
 * header into the request.
 */

import { BRAND } from '../branding.ts';

/** Hard caps, so a pasted blob cannot bloat the row or the request. */
export const MAX_CUSTOM_HEADERS = 20;
/** Sum of name and value UTF-8 bytes across one connection's headers. */
export const MAX_CUSTOM_HEADER_BYTES = 16 * 1024;
export const MAX_HEADER_NAME_LENGTH = 128;
export const MAX_HEADER_VALUE_LENGTH = 8192;

/** RFC 7230 token characters. Anything else cannot be a header name. */
const TOKEN = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;

/**
 * Names the browser will not let a page set. `fetch` drops them without an
 * error, so these are refused up front rather than silently ignored.
 */
const BROWSER_FORBIDDEN = new Set([
  'accept-charset',
  'accept-encoding',
  'connection',
  'content-length',
  'cookie',
  'cookie2',
  'date',
  'dnt',
  'expect',
  'host',
  'keep-alive',
  'origin',
  'referer',
  'set-cookie',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
  'via',
]);

const BROWSER_FORBIDDEN_PREFIXES = ['access-control-', 'proxy-', 'sec-'];

/**
 * Headers Galiot computes per request and hashes into the SigV4 signature.
 * Overriding one makes the signature describe a request that was never sent.
 */
const SIGNING_INPUTS = new Set([
  'authorization',
  'x-amz-algorithm',
  'x-amz-content-sha256',
  'x-amz-credential',
  'x-amz-date',
  'x-amz-expires',
  'x-amz-security-token',
  'x-amz-signature',
  'x-amz-signedheaders',
]);

/**
 * Headers Galiot sets itself and whose value carries meaning elsewhere:
 *   range          resumable downloads restart from a byte offset
 *   content-type   uploads and presigned PUTs must agree with what was signed
 *   content-md5    the integrity check compares it against the ETag
 */
// `x-galiot-bridge-target` is refused so an older saved row cannot inject the
// header the retired companion used to route a request.
const APP_OWNED = new Set(['range', 'content-type', 'content-md5', 'x-galiot-bridge-target']);

/**
 * The app-owned set, sorted, so a test can pin it as a literal list — widening
 * or shrinking it then shows up as a reviewable diff rather than a silent one.
 */
export const APP_OWNED_FOR_TEST = [...APP_OWNED].sort();

/**
 * S3 headers that change what a write or copy does, or that bypass checks
 * Galiot makes itself. Exact names; prefixes follow.
 */
const S3_SEMANTIC = new Set([
  'x-amz-acl', // changes object permissions on every write
  'x-amz-website-redirect-location', // turns uploads into redirects
  'x-amz-bypass-governance-retention', // bypasses object locks
  'x-amz-metadata-directive', // changes copy semantics; Galiot sets copy headers itself
  'x-amz-tagging-directive', // changes copy semantics; Galiot sets copy headers itself
  'if-match', // Galiot owns preconditions (editor saves, overwrite protection)
  'if-none-match', // Galiot owns preconditions
  'if-modified-since', // Galiot owns preconditions
  'if-unmodified-since', // Galiot owns preconditions
  'x-amz-sdk-checksum-algorithm', // integrity values are per request
  'x-amz-trailer', // integrity values are per request
  'x-amz-decoded-content-length', // integrity values are per request
  'x-amz-mfa', // a static MFA value is never valid and is credential-like
  'content-encoding', // transfer and integrity paths assume identity encoding
]);

const S3_SEMANTIC_PREFIXES = [
  'x-amz-grant-', // changes object permissions on every write
  'x-amz-object-lock-', // locks objects against deletion
  'x-amz-copy-source', // changes copy semantics; Galiot sets copy headers itself
  'x-amz-checksum-', // integrity values are per request
];

/**
 * Allowed, but they change how objects are stored, so an imported connection
 * must not carry them in unnoticed. Request-payer and expected-bucket-owner
 * are routing and safety settings rather than storage ones, so they are not
 * part of this group.
 */
const STORAGE_AFFECTING = new Set([
  'x-amz-server-side-encryption',
  'x-amz-server-side-encryption-aws-kms-key-id',
  'x-amz-server-side-encryption-context',
  'x-amz-server-side-encryption-bucket-key-enabled',
  'x-amz-storage-class',
  'x-amz-tagging',
]);

/** Names in `headers` that change how objects are stored. */
export function storageAffectingHeaders(headers: Record<string, string>): string[] {
  return Object.keys(headers).filter((name) => STORAGE_AFFECTING.has(name.trim().toLowerCase()));
}

/**
 * Patterns that mean "this value is a secret". Written as an explicit list
 * rather than a word list so the boundary cases are visible and testable:
 * `x-api-key` and `x-auth-token` are refused, while `x-partition-key` and
 * `x-api-version` are ordinary routing hints and are not.
 */
const CREDENTIAL_PATTERNS: RegExp[] = [
  /^x-amz-(?:copy-source-)?server-side-encryption-customer-key(?:-md5)?$/,
  /authorization/,
  /(?:^|[-_])api[-_]?key(?:$|[-_])/,
  /(?:^|[-_])auth(?:$|[-_])/,
  /(?:^|[-_])bearer(?:$|[-_])/,
  /(?:^|[-_])credential[s]?(?:$|[-_])/,
  /(?:^|[-_])passw(?:or)?d(?:$|[-_])/,
  /(?:^|[-_])private[-_]?key(?:$|[-_])/,
  /(?:^|[-_])secret(?:$|[-_])/,
  /(?:^|[-_])token(?:$|[-_])/,
];

export type HeaderRejection =
  | { kind: 'browser-forbidden' }
  | { kind: 'signing-input' }
  | { kind: 'app-owned' }
  | { kind: 's3-semantic' }
  | { kind: 'credential-looking' }
  | { kind: 'invalid-name' }
  | { kind: 'invalid-value' }
  | { kind: 'name-too-long' }
  | { kind: 'value-too-long' };

/**
 * Why a header name is refused, in words the dialog can show verbatim. Returning
 * a reason rather than a boolean is what makes this usable as UI validation
 * instead of a mystery "invalid header".
 */
export function rejectReason(name: string, value: string): HeaderRejection | null {
  const lower = name.trim().toLowerCase();

  if (lower.length === 0) return { kind: 'invalid-name' };
  if (lower.length > MAX_HEADER_NAME_LENGTH) return { kind: 'name-too-long' };
  if (!TOKEN.test(lower)) return { kind: 'invalid-name' };

  if (BROWSER_FORBIDDEN.has(lower) || BROWSER_FORBIDDEN_PREFIXES.some((p) => lower.startsWith(p))) {
    return { kind: 'browser-forbidden' };
  }
  if (SIGNING_INPUTS.has(lower)) return { kind: 'signing-input' };
  if (APP_OWNED.has(lower)) return { kind: 'app-owned' };
  if (S3_SEMANTIC.has(lower) || S3_SEMANTIC_PREFIXES.some((p) => lower.startsWith(p))) {
    return { kind: 's3-semantic' };
  }

  // `x-amz-meta-*` is user object metadata, stored on the object rather than
  // used to authenticate the request, so it is allowed through even when the
  // metadata happens to be about a token.
  if (!lower.startsWith('x-amz-meta-') && CREDENTIAL_PATTERNS.some((p) => p.test(lower))) {
    return { kind: 'credential-looking' };
  }

  if (/[\r\n\0]/.test(value)) return { kind: 'invalid-value' };
  if (value.length > MAX_HEADER_VALUE_LENGTH) return { kind: 'value-too-long' };

  return null;
}

const REJECTION_TEXT: Record<HeaderRejection['kind'], string> = {
  'browser-forbidden': 'browsers refuse to send this header, so it would be saved and then silently ignored',
  'signing-input': `${BRAND.name} computes this header per request and signs it; overriding it breaks the SigV4 signature`,
  'app-owned': `${BRAND.name} sets this header itself (resumable ranges, upload content type, integrity checks)`,
  's3-semantic':
    `this S3 header changes how objects are stored or bypasses checks ${BRAND.name} makes, so it cannot be sent on every request`,
  'credential-looking':
    'custom headers are stored unencrypted, so a name like this would keep a secret in readable browser storage',
  'invalid-name': 'not a valid HTTP header name',
  'invalid-value': 'header values cannot contain a line break or NUL — that would smuggle a second header',
  'name-too-long': `header name is longer than ${MAX_HEADER_NAME_LENGTH} characters`,
  'value-too-long': `header value is longer than ${MAX_HEADER_VALUE_LENGTH} characters`,
};

export function rejectText(rejection: HeaderRejection): string {
  return REJECTION_TEXT[rejection.kind];
}

/** One header row as the dialog holds it, before it is committed. */
export interface HeaderDraft {
  name: string;
  value: string;
}

const encoder = new TextEncoder();

/** UTF-8 bytes of one header, name plus value. */
function headerBytes(name: string, value: string): number {
  return encoder.encode(name).length + encoder.encode(value).length;
}

export interface HeaderIssue {
  name: string;
  reason: string;
}

export type NormalizeResult =
  | { ok: true; headers: Record<string, string> }
  | { ok: false; issues: HeaderIssue[] };

/**
 * Validates and canonicalises a set of custom headers.
 *
 * Names are lowercased (HTTP header names are case-insensitive, HTTP/2 requires
 * lowercase, and it makes duplicate detection exact). Values are trimmed of
 * surrounding whitespace only — SigV4 collapses inner runs of whitespace when it
 * builds the canonical header, so keeping the value as typed is what the
 * signature will describe.
 *
 * Accepts the shapes that reach it: draft rows from the dialog, a parsed JSONB
 * object from the database, or an entries array.
 */
export function normalizeCustomHeaders(
  input: readonly HeaderDraft[] | Record<string, unknown> | null | undefined,
): NormalizeResult {
  const pairs: [string, string][] = [];

  if (input === null || input === undefined) {
    // nothing to do
  } else if (Array.isArray(input)) {
    for (const row of input) {
      const name = String(row?.name ?? '').trim();
      // A row with no name is an empty trailing row in the editor, not an error.
      if (name.length === 0 && String(row?.value ?? '').trim().length === 0) continue;
      pairs.push([name, String(row?.value ?? '').trim()]);
    }
  } else if (typeof input === 'object') {
    for (const [name, value] of Object.entries(input)) {
      if (typeof value !== 'string') continue;
      const trimmedName = name.trim();
      if (trimmedName.length === 0 && value.trim().length === 0) continue;
      pairs.push([trimmedName, value.trim()]);
    }
  }

  const issues: HeaderIssue[] = [];
  const headers: Record<string, string> = {};
  const seen = new Set<string>();

  for (const [name, value] of pairs) {
    const lower = name.toLowerCase();
    const rejection = rejectReason(name, value);
    if (rejection) {
      issues.push({ name: name || '(blank)', reason: rejectText(rejection) });
      continue;
    }
    if (seen.has(lower)) {
      issues.push({ name, reason: 'is set twice — remove one of them' });
      continue;
    }
    seen.add(lower);
    headers[lower] = value;
  }

  if (pairs.length > MAX_CUSTOM_HEADERS) {
    issues.push({
      name: '(too many)',
      reason: `a connection can carry at most ${MAX_CUSTOM_HEADERS} custom headers`,
    });
  }

  const totalBytes = pairs.reduce((sum, [name, value]) => sum + headerBytes(name, value), 0);
  if (totalBytes > MAX_CUSTOM_HEADER_BYTES) {
    issues.push({
      name: '(too large)',
      reason: `a connection's custom headers can total at most ${MAX_CUSTOM_HEADER_BYTES} bytes`,
    });
  }

  return issues.length === 0 ? { ok: true, headers } : { ok: false, issues };
}

/**
 * Throws on invalid input, for the non-UI paths (repository writes, the worker)
 * where a silent no-op would be worse than a failure.
 */
export function assertSafeCustomHeaders(
  input: readonly HeaderDraft[] | Record<string, unknown> | null | undefined,
): Record<string, string> {
  const result = normalizeCustomHeaders(input);
  if (!result.ok) {
    const detail = result.issues.map((i) => `${i.name}: ${i.reason}`).join('; ');
    throw new Error(`Custom headers were rejected — ${detail}`);
  }
  return result.headers;
}

/**
 * Reads the stored JSONB column defensively.
 *
 * The column is cleartext and survives upgrades, so a row written by an older
 * build — or edited by hand — must never be able to inject a forbidden header.
 *
 * Filtering is per entry rather than all-or-nothing on purpose: one header that
 * a later rule made invalid must not silently disable the other four on a
 * connection that was working. Dropping only the offender keeps the guarantee
 * (a refused header is never sent) without the surprise.
 */
export function parseStoredHeaders(raw: unknown): Record<string, string> {
  return screenStoredHeaders(raw).headers;
}

/**
 * `parseStoredHeaders`, plus what it left out and why, so a caller that can
 * talk to the user (the connection dialog, backup restore) is able to say that
 * a saved header is no longer sent.
 *
 * Entries are accepted until `MAX_CUSTOM_HEADERS` is reached or the next one
 * would take the total past `MAX_CUSTOM_HEADER_BYTES`; the rest are not read.
 * This is the lenient path for rows already on disk. The API boundary is strict.
 */
export function screenStoredHeaders(raw: unknown): { headers: Record<string, string>; dropped: HeaderIssue[] } {
  const headers: Record<string, string> = {};
  const dropped: HeaderIssue[] = [];
  let candidate: unknown = raw;
  if (typeof raw === 'string') {
    try {
      candidate = JSON.parse(raw);
    } catch {
      return { headers, dropped };
    }
  }
  if (candidate === null || candidate === undefined) return { headers, dropped };
  if (typeof candidate !== 'object' || Array.isArray(candidate)) return { headers, dropped };

  let accepted = 0;
  let bytes = 0;
  for (const [name, value] of Object.entries(candidate as Record<string, unknown>)) {
    if (typeof value !== 'string') continue;
    const lower = name.trim().toLowerCase();
    const trimmed = value.trim();
    const rejection = rejectReason(lower, trimmed);
    if (rejection !== null) {
      dropped.push({ name: lower || '(blank)', reason: rejectText(rejection) });
      continue;
    }
    const size = headerBytes(lower, trimmed);
    if (accepted >= MAX_CUSTOM_HEADERS || bytes + size > MAX_CUSTOM_HEADER_BYTES) {
      dropped.push({
        name: lower,
        reason: `a connection can carry at most ${MAX_CUSTOM_HEADERS} custom headers totalling ${MAX_CUSTOM_HEADER_BYTES} bytes`,
      });
      break;
    }
    accepted += 1;
    bytes += size;
    headers[lower] = trimmed;
  }
  return { headers, dropped };
}

/**
 * Overlays the connection's custom headers on the ones a call already needs.
 *
 * Call-specific headers win: `range` on a resumed download and `content-type` on
 * an upload are part of what the signature covers, so a stored header must not
 * displace them. `rejectReason` refuses those names anyway; this is the second
 * line of defence for a row that predates the rule.
 */
export function withCustomHeaders(
  custom: Record<string, string> | undefined,
  call: Record<string, string> = {},
): Record<string, string> {
  if (!custom) return call;
  const merged: Record<string, string> = { ...custom };
  for (const [name, value] of Object.entries(call)) {
    merged[name.toLowerCase()] = value;
  }
  return merged;
}
