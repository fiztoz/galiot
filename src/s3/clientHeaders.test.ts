import { describe, expect, test } from 'bun:test';
import { isStrongETag } from './clientHeaders';

describe('isStrongETag', () => {
  test('accepts one quoted entity tag', () => {
    expect(isStrongETag('"abc"')).toBe(true);
    expect(isStrongETag('"d41d8cd98f00b204e9800998ecf8427e-3"')).toBe(true);
  });

  test('rejects weak, unquoted, empty and malformed tags', () => {
    for (const value of ['W/"abc"', 'abc', '""', '"a"b"', '"abc', 'abc"', '"a b"', '"a\tb"', '"a\nb"', '"a\x00b"', '"a\x7fb"']) {
      expect(isStrongETag(value)).toBe(false);
    }
  });

  test('rejects values that are not strings', () => {
    expect(isStrongETag(null)).toBe(false);
    expect(isStrongETag(undefined)).toBe(false);
  });
});
