import { describe, expect, test } from 'bun:test';
import { isSessionExpired, sessionCacheKey } from './session';

describe('isSessionExpired', () => {
  test('only the server expired-session JSON triggers a reopen', () => {
    expect(isSessionExpired(404, '{"ok":false,"error":"S3 session expired or unknown."}')).toBe(true);
  });

  test('an S3 NoSuchKey 404 is XML and must not reopen the session', () => {
    expect(isSessionExpired(404, '<Error><Code>NoSuchKey</Code></Error>')).toBe(false);
  });

  test('other statuses and other errors are not session expiry', () => {
    expect(isSessionExpired(200, '{"ok":true}')).toBe(false);
    expect(isSessionExpired(403, '{"ok":false,"error":"Missing or incorrect server access token."}')).toBe(false);
    expect(isSessionExpired(404, '{"ok":false,"error":"This link expired or was revoked."}')).toBe(false);
    expect(isSessionExpired(404, '')).toBe(false);
  });
});

describe('sessionCacheKey', () => {
  const base = { profileId: 'p1', endpoint: 'https://s3.example.com', bucket: 'archive', region: 'r1', pathStyle: true,
    credentials: { iv: 'first', ciphertext: 'sealed' } };

  test('same target maps to one key, headers included', () => {
    expect(sessionCacheKey(base)).toBe(sessionCacheKey({ ...base }));
    expect(sessionCacheKey({ ...base, headers: { 'x-a': '1' } })).not.toBe(sessionCacheKey(base));
  });

  test('binds signing authority and addressing to each session', () => {
    for (const change of [{ credentials: { iv: 'new', ciphertext: 'other' } },
      { pathStyle: false }, { region: 'r2' }, { proxyToken: 'updated' }]) {
      expect(sessionCacheKey({ ...base, ...change })).not.toBe(sessionCacheKey(base));
    }
  });

  test('a different bucket or endpoint is a different session', () => {
    expect(sessionCacheKey({ ...base, bucket: 'example-bucket' })).not.toBe(sessionCacheKey(base));
    expect(sessionCacheKey({ ...base, endpoint: 'https://s3.example.com:9000' })).not.toBe(sessionCacheKey(base));
  });
});
