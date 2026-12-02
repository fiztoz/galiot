/** Image types worth offering to the browser's native decoder. A match is not
 * a guarantee that a particular browser has the codec (e.g. HEIC or TIFF). */
const byExtension = new Map(Object.entries({
  png: 'image/png', apng: 'image/apng',
  jpg: 'image/jpeg', jpeg: 'image/jpeg', jpe: 'image/jpeg', jfif: 'image/jpeg',
  gif: 'image/gif', webp: 'image/webp', avif: 'image/avif',
  bmp: 'image/bmp', ico: 'image/x-icon', cur: 'image/x-icon', svg: 'image/svg+xml',
  tif: 'image/tiff', tiff: 'image/tiff', heic: 'image/heic', heif: 'image/heif',
  jxl: 'image/jxl', jp2: 'image/jp2',
}));

const imageTypes = new Set(byExtension.values());
const aliases = new Map(Object.entries({
  'image/vnd.microsoft.icon': 'image/x-icon', 'image/ico': 'image/x-icon',
  'image/x-ms-bmp': 'image/bmp', 'image/jpg': 'image/jpeg', 'image/pjpeg': 'image/jpeg',
  'image/x-png': 'image/png',
}));

export function imageTypeFromFilename(key: string): string | undefined {
  const ext = /\.([a-z0-9]+)$/i.exec(key)?.[1];
  return ext ? byExtension.get(ext.toLowerCase()) : undefined;
}

/** For image subresources only. Prefer explicit MIME; never reinterpret an
 * explicit document type such as text/html based solely on its filename. */
export function imagePreviewType(key: string, mime: string): string | undefined {
  if (imageTypes.has(mime)) return mime;
  const named = imageTypeFromFilename(key);
  if (mime === 'application/octet-stream' || mime === 'binary/octet-stream' || mime === 'text/plain') return named;
  if ((mime === 'application/xml' || mime === 'text/xml') && named === 'image/svg+xml') return named;
  return aliases.get(mime);
}
