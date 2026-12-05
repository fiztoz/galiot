import { describe, expect, test } from 'bun:test';
import { checkProxyTarget } from './proxy';
import {
  privateHostCovered,
  proxyTargetPolicyFromEnv,
  resolveProxyAddresses,
  S3_PRIVATE_ORIGINS_ENV,
  type ProxyAddress,
} from './target';

const policyFor = (origins: string) => proxyTargetPolicyFromEnv({ [S3_PRIVATE_ORIGINS_ENV]: origins });

describe('proxy address validation', () => {
  test('denies private, metadata, mapped, NAT64, and special-use literals by default', () => {
    for (const host of [
      '10.0.0.5', '100.64.0.1', '127.0.0.1', '172.16.0.1', '192.168.0.1',
      '100.100.100.200', '169.254.169.254', '2852039166', '0xa9fea9fe',
      '[::ffff:169.254.169.254]', '[0:0:0:0:0:ffff:a9fe:a9fe]',
      '[::ffff:127.0.0.1]', '[::a9fe:a9fe]', '[::ffff:0:a9fe:a9fe]',
      '[64:ff9b::a9fe:a9fe]', '[64:ff9b::a00:5]',
      '[::1]', '[fc00::1]', '[fe80::1]', '[fe90::1]', '[febf::1]', '[ff02::1]', '[::]', '[fd00:ec2::254]',
      '0.0.0.1', '192.0.2.1', '198.18.0.1', '224.0.0.1', '255.255.255.255',
    ]) expect(checkProxyTarget(`http://${host}/`).ok).toBe(false);
  });

  test('an exact operator origin preserves private S3 gateways only at that origin', async () => {
    const targets = [
      'http://127.0.0.1:9000', 'http://10.0.0.5:9000', 'http://[::1]:9000',
      'http://[::ffff:127.0.0.1]:9000', 'http://[fc00::1]:9000',
    ];
    const policy = policyFor(targets.join(','));
    for (const target of targets) {
      const url = new URL(target);
      expect(checkProxyTarget(url.href, policy).ok).toBe(true);
      await expect(resolveProxyAddresses(url, async () => { throw new Error('literal must not resolve'); }))
        .rejects.toThrow('blocked by server policy');
      expect((await resolveProxyAddresses(url, async () => { throw new Error('literal must not resolve'); }, policy))[0]?.address)
        .toBe(url.hostname.replace(/^\[|\]$/g, ''));
    }

    const named = new URL('https://s3.example.com');
    const namedPolicy = policyFor(named.origin);
    const privateLookup = async () => [{ address: '10.0.0.5', family: 4 }] as ProxyAddress[];
    expect(await resolveProxyAddresses(named, privateLookup, namedPolicy)).toEqual([{ address: '10.0.0.5', family: 4 }]);
    expect(await resolveProxyAddresses(named, async () => [
      { address: '64:ff9b::a00:5', family: 6 },
    ], namedPolicy)).toEqual([{ address: '64:ff9b::a00:5', family: 6 }]);
    await expect(resolveProxyAddresses(new URL('https://s3.example.com:9443'), privateLookup, namedPolicy))
      .rejects.toThrow('blocked by server policy');
  });

  test('allowlisted private DNS still rejects mixed metadata and special-use answers', async () => {
    const url = new URL('https://s3.example.com');
    const policy = policyFor(url.origin);
    for (const address of ['169.254.169.254', '100.100.100.200', '64:ff9b::a9fe:a9fe', 'fd00:ec2::254']) {
      const family = address.includes(':') ? 6 : 4;
      await expect(resolveProxyAddresses(url, async () => [
        { address: '10.0.0.5', family: 4 }, { address, family },
      ], policy)).rejects.toThrow('blocked by server policy');
    }
  });

  test('operator exceptions require exact safe origins', () => {
    for (const value of [
      '*', 'https://*.example.com', 'https://user@s3.example.com', 'https://s3.example.com/bucket',
      'https://s3.example.com?', 'https://s3.example.com,', 'http://169.254.169.254',
      'http://100.100.100.200', 'http://[fd00:ec2::254]',
    ]) expect(() => policyFor(value)).toThrow(S3_PRIVATE_ORIGINS_ENV);
  });

  test('resolves public destinations once and rejects empty or malformed answers', async () => {
    const url = new URL('https://s3.example.com/');
    let calls = 0;
    expect(await resolveProxyAddresses(url, async (hostname) => {
      calls += 1;
      expect(hostname).toBe('s3.example.com');
      return [{ address: '93.184.216.34', family: 4 }];
    })).toEqual([{ address: '93.184.216.34', family: 4 }]);
    expect(calls).toBe(1);
    expect(await resolveProxyAddresses(url, async () => [
      { address: '64:ff9b::5db8:d822', family: 6 },
    ])).toEqual([{ address: '64:ff9b::5db8:d822', family: 6 }]);
    await expect(resolveProxyAddresses(url, async () => [])).rejects.toThrow();
    await expect(resolveProxyAddresses(url, async () => [{ address: '93.184.216.34', family: 6 }])).rejects.toThrow();
  });

  test('a private approval covers the origin and one bucket label, not deeper hosts or other ports', async () => {
    const approved = new URL('https://s3.example.com:9021');
    const policy = policyFor(approved.origin);
    const privateLookup = async () => [{ address: '10.0.0.5', family: 4 }] as ProxyAddress[];
    const reach = (target: string) => resolveProxyAddresses(new URL(target), privateLookup, policy, approved);
    expect(await reach('https://archive.s3.example.com:9021')).toEqual([{ address: '10.0.0.5', family: 4 }]);
    expect(await reach('https://s3.example.com:9021')).toEqual([{ address: '10.0.0.5', family: 4 }]);
    await expect(reach('https://a.b.s3.example.com:9021')).rejects.toThrow('blocked by server policy');
    await expect(reach('https://archive.s3.example.com:9022')).rejects.toThrow('blocked by server policy');
    await expect(reach('http://archive.s3.example.com:9021')).rejects.toThrow('blocked by server policy');
    await expect(reach('https://archive.other.example.com:9021')).rejects.toThrow('blocked by server policy');
    expect(privateHostCovered(new URL('https://s3.example.com.evil.example.com:9021'), approved)).toBe(false);
  });
});
