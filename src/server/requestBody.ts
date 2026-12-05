import { readBoundedText } from '../lib/boundedBody.ts';
import { MAX_CUSTOM_HEADER_BYTES, MAX_CUSTOM_HEADERS } from '../s3/customHeaders.ts';
import { assertSafeObjectKey } from '../s3/url.ts';
import { SERVER_MAX_REQUEST_BODY_BYTES } from './protocol.ts';

export const JSON_LIMIT = 1_000_000;

export const UPLOAD_CAP_DEFAULT = 100 * 1024 * 1024;
export const UPLOAD_CAP_MAX = SERVER_MAX_REQUEST_BODY_BYTES;

/** Caller mistake, not an upstream failure. Surfaced as 400, not 502. */
export class BadRequestError extends Error {}

/** A control request body over the JSON limit. Surfaced as 413. */
export class PayloadTooLargeError extends Error {}

/** Headers for every control answer: data only, never rendered or framed. */
export const CONTROL_HEADERS = {
  'cache-control': 'no-store',
  'x-content-type-options': 'nosniff',
  'content-security-policy': "default-src 'none'; frame-ancestors 'none'",
} as const;

export function json(payload: unknown, status: number): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'content-type': 'application/json', ...CONTROL_HEADERS },
  });
}

export function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

export function asString(value: unknown, max = 2048): string | undefined {
  if (typeof value !== 'string') return undefined;
  if (value.length > max) return undefined;
  return value;
}

export function requireString(value: unknown, name: string, max = 2048): string {
  const text = asString(value, max);
  if (!text) throw new BadRequestError(`${name} is required.`);
  return text;
}

export function grantKey(value: unknown, name = 'key'): string {
  const key = requireString(value, name, 1024);
  try {
    assertSafeObjectKey(key);
  } catch {
    throw new BadRequestError(`${name}: this object key cannot be represented exactly by the S3 transport.`);
  }
  return key;
}

export async function readJson(request: Request): Promise<Record<string, unknown>> {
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
export function countedBody(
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
export function contentMd5Header(request: Request): Record<string, string> {
  const digest = request.headers.get('content-md5');
  return digest && /^[A-Za-z0-9+/]{22}==$/.test(digest) ? { 'content-md5': digest } : {};
}

export function uploadLength(request: Request): { ok: true; length: string } | { ok: false; status: 411 | 400 } {
  const length = request.headers.get('content-length');
  if (length === null) return { ok: false, status: 411 };
  if (!/^(0|[1-9]\d*)$/.test(length) || !Number.isSafeInteger(Number(length))) return { ok: false, status: 400 };
  return { ok: true, length };
}

export function numberOr(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

/** Strict bound on headers arriving over the API; stored rows are screened more leniently. */
export function customHeadersWithinCaps(raw: unknown): boolean {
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
