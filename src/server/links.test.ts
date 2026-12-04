import { describe, expect, test } from 'bun:test';
import {
  isLinkToken,
  LinkKeyError,
  LinkStore,
  linkStoreFromEnv,
  LinkStoreUnavailableError,
  MemoryLinkBackend,
  OnDemandRedis,
  RedisLinkBackend,
  type LinkRecord,
} from './links';
import { FakeRedis } from './redis.fixture';
import { SessionStoreCapacityError } from './sessions';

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

describe('sealed link records', () => {
  test('a stored record reveals neither the object nor its presigned URLs', async () => {
    const redis = new FakeRedis();
    const links = new LinkStore(new RedisLinkBackend(redis), { key: LINK_KEY });
    const token = await links.create(READ, 60_000);
    expect(isLinkToken(token)).toBe(true);

    const [stored] = [...redis.data];
    const [storedKey, entry] = stored!;
    expect(storedKey.startsWith('galiot:link:')).toBe(true);
    const dump = storedKey + entry.value;
    for (const plain of ['reports/q3.pdf', 'X-Amz-Signature', 's3.example.com', token.slice(23)]) {
      expect(dump).not.toContain(plain);
    }
    expect(await links.open(token)).toMatchObject(READ);
  });

  test('a record opens only with its own token and untampered bytes', async () => {
    const redis = new FakeRedis();
    const links = new LinkStore(new RedisLinkBackend(redis), { key: LINK_KEY });
    const first = await links.create(READ, 60_000);
    const second = await links.create(READ, 60_000);
    const [[firstKey, firstEntry], [secondKey, secondEntry]] = [...redis.data] as [
      [string, { value: string; expiresAt: number }],
      [string, { value: string; expiresAt: number }],
    ];

    // Each ciphertext is bound to its own record ID.
    redis.data.set(secondKey, { ...firstEntry });
    expect(await links.open(second)).toBeNull();
    redis.data.set(secondKey, secondEntry);

    const flipped = firstEntry.value.slice(0, -2) + (firstEntry.value.endsWith('AA') ? 'BB' : 'AA');
    redis.data.set(firstKey, { ...firstEntry, value: flipped });
    expect(await links.open(first)).toBeNull();

    const guessed = first.slice(0, -1) + (first.endsWith('A') ? 'B' : 'A');
    expect(await links.open(guessed)).toBeNull();
    expect(await links.open(second)).toMatchObject(READ);
  });

  test('records expire with their link', async () => {
    let now = 1_000_000;
    const links = new LinkStore(new MemoryLinkBackend(500, () => now), { now: () => now });
    const token = await links.create(READ, 60_000);
    now += 59_999;
    expect(await links.open(token)).not.toBeNull();
    now += 1;
    expect(await links.open(token)).toBeNull();

    const redis = new FakeRedis();
    await new LinkStore(new RedisLinkBackend(redis), { key: LINK_KEY }).create(READ, 60_000);
    expect(redis.commands[0]).toEqual(['SET', expect.stringMatching(/^galiot:link:/), expect.any(String), 'PX', '60000', 'NX']);
  });
});

describe('link key', () => {
  const INTERNAL: Omit<LinkRecord, 'expiresAt'> = {
    ...READ,
    endpoint: 'http://10.0.0.5:9000',
    get: 'http://10.0.0.5:9000/private/payroll.csv',
    head: 'http://10.0.0.5:9000/private/payroll.csv',
  };

  test('writing to the store does not create a link this server serves', async () => {
    const redis = new FakeRedis();
    const galiot = new LinkStore(new RedisLinkBackend(redis), { key: LINK_KEY });
    // Someone with the Redis password runs this code with a key of their own
    // and writes a record pointing wherever they like.
    const intruder = new LinkStore(new RedisLinkBackend(redis), { key: 'intruder-guess-0123456789abcdefghijkl' });
    const forged = await intruder.create(INTERNAL, 60_000);
    expect(redis.data.size).toBe(1);
    expect(await galiot.open(forged)).toBeNull();
    expect(await galiot.claim(forged)).toBeNull();
  });

  test('a store copy and a link token open nothing without the link key', async () => {
    const redis = new FakeRedis();
    const galiot = new LinkStore(new RedisLinkBackend(redis), { key: LINK_KEY });
    const token = await galiot.create(READ, 60_000);
    const copy = new FakeRedis();
    for (const [key, entry] of redis.data) copy.data.set(key, { ...entry });
    const withoutKey = new LinkStore(new RedisLinkBackend(copy), { key: 'not-the-pod-key-0123456789abcdefghij' });
    expect(await withoutKey.open(token)).toBeNull();
    // Every replica with the same key serves it.
    expect(await new LinkStore(new RedisLinkBackend(copy), { key: LINK_KEY }).open(token)).toMatchObject(READ);
  });

  test('a shared store needs a link key of real strength', () => {
    const backend = new RedisLinkBackend(new FakeRedis());
    expect(() => new LinkStore(backend)).toThrow(LinkKeyError);
    expect(() => new LinkStore(backend, { key: 'short-key' })).toThrow(LinkKeyError);
    expect(() => new LinkStore(backend, { key: ' '.repeat(40) })).toThrow(LinkKeyError);
    expect(() => new LinkStore(backend, { key: new Uint8Array(16) })).toThrow(LinkKeyError);
    expect(new LinkStore(backend, { key: new Uint8Array(32).fill(7) }).shared).toBe(true);
    // A memory store makes its own key; it never leaves the process.
    expect(new LinkStore(new MemoryLinkBackend()).shared).toBe(false);
  });
});

describe('link lifecycle', () => {
  test('a write link is claimed once, even by two replicas at the same moment', async () => {
    const redis = new FakeRedis();
    const a = new LinkStore(new RedisLinkBackend(redis), { key: LINK_KEY });
    const b = new LinkStore(new RedisLinkBackend(redis), { key: LINK_KEY });
    const token = await a.create(WRITE, 60_000);
    expect(await b.open(token)).toMatchObject(WRITE);
    const claims = await Promise.all([a.claim(token), b.claim(token)]);
    expect(claims.filter(Boolean)).toHaveLength(1);
    expect(await a.open(token)).toBeNull();

    const memory = new LinkStore(new MemoryLinkBackend());
    const local = await memory.create(WRITE, 60_000);
    const localClaims = await Promise.all([memory.claim(local), memory.claim(local)]);
    expect(localClaims.filter(Boolean)).toHaveLength(1);
  });

  test('revocation is confirmed only when the store can vouch for it', async () => {
    const issuer = new LinkStore(new MemoryLinkBackend());
    const token = await issuer.create(READ, 60_000);
    // Another process's memory store cannot know whether the link is live.
    expect(await new LinkStore(new MemoryLinkBackend()).revoke(token)).toBe(false);
    expect(await issuer.revoke(token)).toBe(true);
    expect(await issuer.revoke(token)).toBe(true);
    expect(await issuer.open(token)).toBeNull();

    // A shared store holds the only copy: any replica can confirm.
    const redis = new FakeRedis();
    const a = new LinkStore(new RedisLinkBackend(redis), { key: LINK_KEY });
    const shared = await a.create(READ, 60_000);
    expect(await new LinkStore(new RedisLinkBackend(redis), { key: LINK_KEY }).revoke(shared)).toBe(true);
    expect(await a.open(shared)).toBeNull();
    // A session-bound preview token is not a link.
    expect(await a.revoke('p'.repeat(43) + '_' + 'q'.repeat(43))).toBe(false);
  });

  test('a full memory store refuses a new link without dropping a live one', async () => {
    const links = new LinkStore(new MemoryLinkBackend(2));
    const first = await links.create(READ, 60_000);
    await links.create(READ, 60_000);
    await expect(links.create(READ, 60_000)).rejects.toBeInstanceOf(SessionStoreCapacityError);
    expect(await links.open(first)).not.toBeNull();
  });

  test('an unreachable store is reported as unavailable', async () => {
    const redis = new FakeRedis();
    const links = new LinkStore(new RedisLinkBackend(redis), { key: LINK_KEY });
    const token = await links.create(READ, 60_000);
    redis.down = true;
    await expect(links.open(token)).rejects.toBeInstanceOf(LinkStoreUnavailableError);
    await expect(links.claim(token)).rejects.toBeInstanceOf(LinkStoreUnavailableError);
    await expect(links.revoke(token)).rejects.toBeInstanceOf(LinkStoreUnavailableError);
    await expect(links.create(READ, 60_000)).rejects.toBeInstanceOf(LinkStoreUnavailableError);
  });
});

describe('Redis connection', () => {
  test('connects on demand, once for concurrent commands, and again after the client gives up', async () => {
    let connected = false;
    let connects = 0;
    let refuse = false;
    const sent: string[] = [];
    const client = {
      get connected() { return connected; },
      async connect() {
        connects++;
        if (refuse) throw new Error('connection refused');
        connected = true;
      },
      async send(command: string) {
        sent.push(command);
        return 'PONG';
      },
    };
    const redis = new OnDemandRedis(client);
    await Promise.all([redis.send('PING', []), redis.send('PING', [])]);
    expect(connects).toBe(1);
    expect(sent).toEqual(['PING', 'PING']);

    connected = false;
    refuse = true;
    await expect(redis.send('PING', [])).rejects.toThrow('connection refused');
    refuse = false;
    await redis.send('PING', []);
    expect(connects).toBe(3);
  });

  test('configuration: memory by default; a malformed URL fails without echoing it', () => {
    expect(linkStoreFromEnv({}).links.shared).toBe(false);
    let message = '';
    try {
      linkStoreFromEnv({ GALIOT_REDIS_URL: 'http://:hunter2@cache.example.com:6379' });
    } catch (error) {
      message = String(error);
    }
    expect(message).toContain('redis://');
    expect(message).not.toContain('hunter2');
    expect(() => linkStoreFromEnv({ GALIOT_REDIS_URL: 'not a url' })).toThrow('GALIOT_REDIS_URL');
  });

  test('configuration: Redis needs a link key, checked without echoing it', () => {
    const url = 'redis://:hunter2@10.0.0.5:6379/0';
    expect(() => linkStoreFromEnv({ GALIOT_REDIS_URL: url })).toThrow('GALIOT_LINK_KEY');
    expect(() => linkStoreFromEnv({ GALIOT_REDIS_URL: url, GALIOT_LINK_KEY: '   ' })).toThrow('GALIOT_LINK_KEY');
    let message = '';
    try {
      linkStoreFromEnv({ GALIOT_REDIS_URL: url, GALIOT_LINK_KEY: 'tooshort-secret' });
    } catch (error) {
      message = String(error);
    }
    expect(message).toContain('at least 32');
    expect(message).not.toContain('tooshort-secret');
    expect(message).not.toContain('hunter2');

    // The client connects on the first command, so nothing is dialled here.
    const store = linkStoreFromEnv({ GALIOT_REDIS_URL: url, GALIOT_LINK_KEY: LINK_KEY });
    expect(store.links.shared).toBe(true);
    expect(store.label).toContain('shared by every replica');
  });
});
