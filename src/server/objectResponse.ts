import { imagePreviewType } from '../lib/imageTypes.ts';

/** Preserve object bytes and restrict inline rendering to safe request contexts. */
export function relayObjectResponse(upstream: Response, method: string, key?: string, destination?: string | null, raw = false): Response {
  const headers = new Headers({
    'cache-control': 'no-store',
    'content-security-policy': "sandbox; default-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
    'x-content-type-options': 'nosniff',
    'referrer-policy': 'no-referrer',
  });
  for (const name of ['accept-ranges', 'content-range', 'content-length', 'content-encoding', 'etag', 'last-modified', 'x-amz-version-id']) {
    const value = upstream.headers.get(name);
    if (value !== null) headers.set(name, value);
  }
  const originalType = upstream.headers.get('content-type') || 'application/octet-stream';
  const mime = originalType.split(';')[0]?.trim().toLowerCase() ?? '';
  const previewType = !raw && upstream.ok && destination === 'image' ? imagePreviewType(key ?? '', mime) : undefined;
  const inline = !raw && INLINE_TYPES.has(mime);
  if (raw) headers.delete('content-encoding');
  headers.set('x-galiot-object-type', originalType);
  headers.set('content-type', previewType ?? (inline ? mime : 'application/octet-stream'));
  if (!previewType && (!inline || upstream.headers.get('content-disposition')?.toLowerCase().startsWith('attachment'))) {
    const filename = key?.split('/').pop();
    const encoded = filename && encodeURIComponent(filename).replace(/['()*]/g, ch => '%' + ch.charCodeAt(0).toString(16));
    headers.set('content-disposition', encoded ? "attachment; filename*=UTF-8''" + encoded : 'attachment');
  }
  const empty = method === 'HEAD' || upstream.status === 204 || upstream.status === 205 || upstream.status === 304;
  return new Response(empty ? null : upstream.body, { status: upstream.status, headers });
}

const INLINE_TYPES = new Set([
  'application/pdf', 'text/plain', 'image/jpeg', 'image/png', 'image/webp', 'image/gif',
  'image/avif', 'image/bmp', 'image/x-icon', 'audio/mpeg', 'audio/mp4', 'audio/wav',
  'audio/ogg', 'audio/flac', 'audio/aac', 'audio/webm', 'video/mp4', 'video/webm',
  'video/ogg', 'video/quicktime',
]);
