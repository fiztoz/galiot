import { expect, test } from 'bun:test';
import { mediaKind } from '../editor/filetypes';
import { imagePreviewType } from './imageTypes';

test.each([
  ['png', 'image/png'], ['apng', 'image/apng'], ['jpg jpeg jpe jfif', 'image/jpeg'],
  ['gif', 'image/gif'], ['webp', 'image/webp'], ['avif', 'image/avif'], ['bmp', 'image/bmp'],
  ['ico cur', 'image/x-icon'], ['svg', 'image/svg+xml'], ['tif tiff', 'image/tiff'],
  ['heic', 'image/heic'], ['heif', 'image/heif'], ['jp2', 'image/jp2'], ['jxl', 'image/jxl'],
])('editor and relay agree on %s images', (extensions, type) => {
  for (const ext of extensions.split(' ')) {
    const name = `folder/FILE.${ext.toUpperCase()}`;
    expect(mediaKind(name, null)).toBe('image');
    expect(imagePreviewType(name, 'application/octet-stream')).toBe(type);
    expect(imagePreviewType('extensionless', type)).toBe(type);
  }
});

test('explicit MIME wins over a filename; generic metadata needs a recognized extension', () => {
  expect(imagePreviewType('a.png', 'image/jpeg')).toBe('image/jpeg');
  expect(imagePreviewType('a.png', 'image/vnd.microsoft.icon')).toBe('image/x-icon');
  expect(imagePreviewType('a.png', 'text/html')).toBeUndefined();
  expect(imagePreviewType('a.png', 'application/xml')).toBeUndefined();
  expect(imagePreviewType('a.svg/file', 'application/octet-stream')).toBeUndefined();
  expect(imagePreviewType('a.bin', 'image/unknown')).toBeUndefined();
});
