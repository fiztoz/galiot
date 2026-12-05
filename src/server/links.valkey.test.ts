import { describe, expect, test } from 'bun:test';
import { linkStoreFromEnv, LinkStoreUnavailableError, type LinkRecord } from './links';

/**
 * Link-store behavior against a real Redis/Valkey server. Skipped unless
 * GALIOT_TEST_REDIS_URL points at one (CI starts a throwaway container; see the
 * `live` job in .github/workflows/deploy.yml). Use a dedicated database number
 * in the URL, for example /15. Tokens are random, so tests never collide and
 * nothing here runs FLUSHDB.
 */
const REDIS_URL = process.env.GALIOT_TEST_REDIS_URL;

/** The secret every Galiot replica shares and the store never holds. */
const LINK_KEY = 'pod-link-key-for-tests-0123456789abcdef';

const READ: Omit<LinkRecord, 'expiresAt'> = {
  kind: 'read',
  key: 'reports/q3.pdf',
  endpoint: 'https://s3.example.com',
  headers: {},
  get: 'https://s3.example.com/archive/reports/q3.pdf?X-Amz-Signature=get',
  head: 'https://s3.example.com/archive/reports/q3.pdf?X-Amz-Signature=head',
};

const WRITE: Omit<LinkRecord, 'expiresAt'> = {
  kind: 'write',
  key: 'inbox/a.bin',
  endpoint: 'https://s3.example.com',
  headers: {},
  put: 'https://s3.example.com/archive/inbox/a.bin?X-Amz-Signature=put',
  maxBytes: 16,
};

/** One store per call: its own client, standing in for one replica. */
function replica(url: string) {
  return linkStoreFromEnv({ GALIOT_REDIS_URL: url, GALIOT_LINK_KEY: LINK_KEY });
}

describe.skipIf(!REDIS_URL)('link store against a real Redis/Valkey server', () => {
  const url = REDIS_URL ?? '';

  test('the health check passes and a created link round-trips', async () => {
    const { links, check } = replica(url);
    await expect(check?.()).resolves.toBeUndefined();
    const token = await links.create(READ, 60_000);
    expect(await links.open(token)).toMatchObject(READ);
    await links.revoke(token);
  });

  test('a write link is claimed exactly once by two replicas at the same moment', async () => {
    const a = replica(url).links;
    const b = replica(url).links;
    const token = await a.create(WRITE, 60_000);
    expect(await b.open(token)).toMatchObject(WRITE);
    const claims = await Promise.all([a.claim(token), b.claim(token)]);
    expect(claims.filter(Boolean)).toHaveLength(1);
    expect(await a.open(token)).toBeNull();
  });

  test('a link is gone once its TTL passes', async () => {
    const { links } = replica(url);
    const token = await links.create(READ, 1_000);
    expect(await links.open(token)).not.toBeNull();
    const deadline = performance.now() + 5_000;
    let record = await links.open(token);
    while (record !== null && performance.now() < deadline) {
      await Bun.sleep(100);
      record = await links.open(token);
    }
    expect(record).toBeNull();
  });

  test('revoking from one replica makes the link unusable on another', async () => {
    const a = replica(url).links;
    const b = replica(url).links;
    const token = await a.create(READ, 60_000);
    expect(await a.open(token)).not.toBeNull();
    expect(await b.revoke(token)).toBe(true);
    expect(await a.open(token)).toBeNull();
  });

  test('an unreachable server fails fast with LinkStoreUnavailableError', async () => {
    const live = replica(url).links;
    const token = await live.create(READ, 60_000);
    const { links } = replica('redis://127.0.0.1:1/0');
    const started = performance.now();
    await expect(links.open(token)).rejects.toBeInstanceOf(LinkStoreUnavailableError);
    expect(performance.now() - started).toBeLessThan(2_000);
    await live.revoke(token);
  });
});
