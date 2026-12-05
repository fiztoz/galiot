import { describe, expect, spyOn, test } from 'bun:test';
import { assertBindAllowed, checkProxyTarget, isBlockedProxyHost, proxyListenConfig } from './proxy';
import { proxyTargetPolicyFromEnv, S3_PRIVATE_ORIGINS_ENV } from './target';

describe('proxy target policy', () => {
  test('allows public endpoints and defaults private addresses to denied', () => {
    expect(checkProxyTarget('https://s3.example.com/bucket').ok).toBe(true);
    expect(checkProxyTarget('http://10.0.0.5:9000/bucket').ok).toBe(false);
    expect(checkProxyTarget('http://127.0.0.1:9000/bucket').ok).toBe(false);
  });

  test('allows private addresses only for exact operator origins', () => {
    const policy = proxyTargetPolicyFromEnv({ [S3_PRIVATE_ORIGINS_ENV]: 'http://10.0.0.5:9000' });
    expect(checkProxyTarget('http://10.0.0.5:9000/bucket', policy).ok).toBe(true);
    expect(checkProxyTarget('https://10.0.0.5:9000/bucket', policy).ok).toBe(false);
    expect(checkProxyTarget('http://10.0.0.5:9001/bucket', policy).ok).toBe(false);
  });

  test('rejects a non-http scheme', () => {
    expect(checkProxyTarget('file:///tmp/notes').ok).toBe(false);
  });

  test('blocks the link-local range used by cloud metadata services', () => {
    expect(isBlockedProxyHost('169.254.169.254')).toBe(true);
    expect(isBlockedProxyHost('0.0.0.0')).toBe(true);
    expect(checkProxyTarget('http://169.254.1.1/latest').ok).toBe(false);
  });

  test('a public bind without a gate is refused unless explicitly opened', () => {
    expect(() => assertBindAllowed('0.0.0.0', null, false)).toThrow(/PROXY/);
    expect(() => assertBindAllowed('127.0.0.1', null, false)).not.toThrow();
    expect(() => assertBindAllowed('0.0.0.0', 'alpha-gate-0123456789-abcdefghij', false)).not.toThrow();
    expect(() => assertBindAllowed('0.0.0.0', null, true)).not.toThrow();
  });

  test('a short gate on a non-loopback bind warns once and still starts', () => {
    const warn = spyOn(console, 'warn').mockImplementation(() => {});
    try {
      expect(() => assertBindAllowed('0.0.0.0', 'short-gate', false)).not.toThrow();
      expect(warn).toHaveBeenCalledTimes(1);
      expect(String(warn.mock.calls[0]?.[0])).toContain('access gate is shorter');
    } finally {
      warn.mockRestore();
    }
  });

  test('public origins without a gate are refused unless the gate or open mode is set', () => {
    const base = { GALIOT_PUBLIC_ORIGINS: 'https://galiot.example.com' };
    expect(() => proxyListenConfig(base)).toThrow('GALIOT_PUBLIC_ORIGINS without a gate');
    expect(proxyListenConfig({ ...base, GALIOT_GATE: 'alpha-gate-0123456789-abcdefghij' }).origins).toEqual(['https://galiot.example.com']);
    expect(proxyListenConfig({ ...base, GALIOT_GATE_OPEN: '1' }).origins).toEqual(['https://galiot.example.com']);
    expect(proxyListenConfig({ ...base, GALIOT_PROXY_OPEN: '1' }).open).toBe(true);
    expect(proxyListenConfig({}).origins).toEqual([]);
  });
});
