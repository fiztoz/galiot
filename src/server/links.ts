/**
 * Share and upload links that any replica can serve.
 *
 * A link record holds presigned URLs for one object, never the connection's S3
 * keys. Its record ID and its AES-256-GCM key are both derived from two
 * secrets: the link token, which only the link holder has, and the link key,
 * which only the Galiot pods have. The store sees neither, so:
 *
 * - a copy of the store (a Redis dump, an RDB file, a backup) opens nothing,
 *   even together with the link key;
 * - writing to the store does not create a working link: without the link key
 *   nobody can seal a record that this server accepts.
 *
 * This does not hide a link from whoever runs this process or logs request
 * paths in front of it: the server decrypts a record to serve it. See
 * SECURITY_DEEP_DIVE.md.
 */

import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from 'node:crypto';
import { SessionStoreCapacityError } from './sessions.ts';

export const REDIS_URL_ENV = 'GALIOT_REDIS_URL';
export const LINK_KEY_ENV = 'GALIOT_LINK_KEY';
/** Characters for a link key given as text, e.g. `openssl rand -base64 32` (44). */
export const MIN_LINK_KEY_LENGTH = 32;
const REDIS_PREFIX = 'galiot:link:';
const MAX_MEMORY_LINKS = 500;
const HKDF_LABEL = 'galiot-link-v1';
const IV_BYTES = 12;
const TAG_BYTES = 16;

/**
 * `<process issuer>_<secret>`: 22 + 1 + 43 base64url characters. Session-bound
 * preview grants use 43 + 1 + 43, so the two never collide.
 */
const LINK_TOKEN = /^[A-Za-z0-9_-]{22}_[A-Za-z0-9_-]{43}$/;

export function isLinkToken(token: string): boolean {
  return LINK_TOKEN.test(token);
}

export interface LinkRecord {
  kind: 'read' | 'write';
  /** Object key, for the download name and the preview type. */
  key: string;
  /** Connection endpoint. Every dispatch is checked against the target policy for it. */
  endpoint: string;
  /** Connection custom headers. They are signed into the URLs, so they must be sent. */
  headers: Record<string, string>;
  /** Read links: presigned GET and HEAD. The signature covers the method. */
  get?: string;
  head?: string;
  /** Write links: presigned PUT, with the byte cap this server enforces. */
  put?: string;
  maxBytes?: number;
  expiresAt: number;
}

export interface LinkBackend {
  /** True when every replica reads the same records. */
  readonly shared: boolean;
  /** Stores a new record that disappears after ttlMs. */
  put(id: string, value: string, ttlMs: number): Promise<void>;
  get(id: string): Promise<string | null>;
  /** Reads and deletes in one atomic step, so a write link is used once. */
  take(id: string): Promise<string | null>;
  /** True when a record was deleted. */
  delete(id: string): Promise<boolean>;
}

/** The link store could not be reached. Link holders see a generic 503. */
export class LinkStoreUnavailableError extends Error {
  constructor(options?: { cause?: unknown }) {
    super('Share links are temporarily unavailable. Try again later.', options);
    this.name = 'LinkStoreUnavailableError';
  }
}

/** The link key must be shared by every replica and stay out of the store. */
export class LinkKeyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'LinkKeyError';
  }
}

function linkKeyBytes(key: string | Uint8Array): Buffer {
  if (typeof key === 'string') {
    const text = key.trim();
    if (text.length < MIN_LINK_KEY_LENGTH) {
      throw new LinkKeyError(`${LINK_KEY_ENV} must be at least ${MIN_LINK_KEY_LENGTH} characters, e.g. the output of openssl rand -base64 32.`);
    }
    return Buffer.from(text, 'utf8');
  }
  if (key.byteLength < 32) throw new LinkKeyError('A link key must be at least 32 bytes.');
  return Buffer.from(key);
}

/**
 * HKDF-Extract computes HMAC(link key, token), so each output needs both
 * secrets: the token alone does not find or open a record, and the link key
 * alone does not either.
 */
function derive(token: string, linkKey: Buffer): { id: string; key: Buffer } {
  return {
    id: Buffer.from(hkdfSync('sha256', token, linkKey, `${HKDF_LABEL} record id`, 32)).toString('base64url'),
    key: Buffer.from(hkdfSync('sha256', token, linkKey, `${HKDF_LABEL} record key`, 32)),
  };
}

function seal(record: LinkRecord, key: Buffer, id: string): string {
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(Buffer.from(id));
  const plain = Buffer.from(JSON.stringify(record));
  try {
    const body = Buffer.concat([cipher.update(plain), cipher.final()]);
    return Buffer.concat([iv, body, cipher.getAuthTag()]).toString('base64url');
  } finally {
    plain.fill(0);
  }
}

function unseal(value: string, key: Buffer, id: string): LinkRecord | null {
  const bytes = Buffer.from(value, 'base64url');
  if (bytes.length <= IV_BYTES + TAG_BYTES) return null;
  let plain: Buffer | undefined;
  try {
    const decipher = createDecipheriv('aes-256-gcm', key, bytes.subarray(0, IV_BYTES));
    decipher.setAAD(Buffer.from(id));
    decipher.setAuthTag(bytes.subarray(bytes.length - TAG_BYTES));
    plain = Buffer.concat([decipher.update(bytes.subarray(IV_BYTES, bytes.length - TAG_BYTES)), decipher.final()]);
    return asLinkRecord(JSON.parse(plain.toString('utf8')));
  } catch {
    return null;
  } finally {
    plain?.fill(0);
  }
}

function asLinkRecord(value: unknown): LinkRecord | null {
  if (!value || typeof value !== 'object') return null;
  const record = value as Partial<LinkRecord>;
  const urls = record.kind === 'read' ? [record.get, record.head] : record.kind === 'write' ? [record.put] : null;
  if (!urls || urls.some(url => typeof url !== 'string')) return null;
  if (typeof record.key !== 'string' || typeof record.endpoint !== 'string' ||
      typeof record.expiresAt !== 'number' || !record.headers || typeof record.headers !== 'object') return null;
  return record as LinkRecord;
}

export interface LinkStoreOptions {
  /**
   * Secret mixed into every record ID and record key. Required for a shared
   * backend, where every replica must use the same one. A memory store
   * defaults to a random key that never leaves this process.
   */
  key?: string | Uint8Array;
  now?: () => number;
}

export class LinkStore {
  /** Lets a memory store confirm that a link it issued is gone. */
  private readonly issuer = randomBytes(16).toString('base64url');
  private readonly linkKey: Buffer;
  private readonly now: () => number;

  constructor(
    private readonly backend: LinkBackend,
    options: LinkStoreOptions = {},
  ) {
    if (options.key === undefined && backend.shared) {
      throw new LinkKeyError(`A shared link store needs ${LINK_KEY_ENV}, the same on every replica.`);
    }
    this.linkKey = options.key === undefined ? randomBytes(32) : linkKeyBytes(options.key);
    this.now = options.now ?? Date.now;
  }

  /** True when every replica sees the same links. */
  get shared(): boolean {
    return this.backend.shared;
  }

  async create(record: Omit<LinkRecord, 'expiresAt'>, ttlMs: number): Promise<string> {
    const token = `${this.issuer}_${randomBytes(32).toString('base64url')}`;
    const { id, key } = derive(token, this.linkKey);
    try {
      const value = seal({ ...record, expiresAt: this.now() + ttlMs }, key, id);
      await this.call(() => this.backend.put(id, value, ttlMs));
    } finally {
      key.fill(0);
    }
    return token;
  }

  /** The live record, or null. Does not consume it. */
  open(token: string): Promise<LinkRecord | null> {
    return this.read(token, id => this.backend.get(id));
  }

  /** Consumes the record. Across all replicas, only one caller gets it. */
  claim(token: string): Promise<LinkRecord | null> {
    return this.read(token, id => this.backend.take(id));
  }

  /** True when the link is confirmed inactive. */
  async revoke(token: string): Promise<boolean> {
    if (!isLinkToken(token)) return false;
    const { id, key } = derive(token, this.linkKey);
    key.fill(0);
    const deleted = await this.call(() => this.backend.delete(id));
    // A shared store holds the only copy, so absence means inactive. A memory
    // store can vouch only for links its own process issued.
    return deleted || this.backend.shared || token.startsWith(this.issuer + '_');
  }

  private async read(token: string, load: (id: string) => Promise<string | null>): Promise<LinkRecord | null> {
    if (!isLinkToken(token)) return null;
    const { id, key } = derive(token, this.linkKey);
    try {
      const value = await this.call(() => load(id));
      const record = value === null ? null : unseal(value, key, id);
      return record && record.expiresAt > this.now() ? record : null;
    } finally {
      key.fill(0);
    }
  }

  private async call<T>(operation: () => Promise<T>): Promise<T> {
    try {
      return await operation();
    } catch (error) {
      if (error instanceof SessionStoreCapacityError) throw error;
      throw new LinkStoreUnavailableError({ cause: error });
    }
  }
}

/** Links that live in this process. Every replica has its own. */
export class MemoryLinkBackend implements LinkBackend {
  readonly shared = false;
  private readonly records = new Map<string, { value: string; expiresAt: number }>();

  constructor(
    private readonly max = MAX_MEMORY_LINKS,
    private readonly now: () => number = Date.now,
  ) {}

  put(id: string, value: string, ttlMs: number): Promise<void> {
    const now = this.now();
    for (const [key, record] of this.records) {
      if (record.expiresAt <= now) this.records.delete(key);
    }
    if (this.records.size >= this.max) return Promise.reject(new SessionStoreCapacityError('media'));
    this.records.set(id, { value, expiresAt: now + ttlMs });
    return Promise.resolve();
  }

  get(id: string): Promise<string | null> {
    return Promise.resolve(this.live(id));
  }

  /** Read and delete with no await in between, so no other request can interleave. */
  take(id: string): Promise<string | null> {
    const value = this.live(id);
    this.records.delete(id);
    return Promise.resolve(value);
  }

  delete(id: string): Promise<boolean> {
    return Promise.resolve(this.records.delete(id));
  }

  private live(id: string): string | null {
    const record = this.records.get(id);
    if (!record) return null;
    if (record.expiresAt > this.now()) return record.value;
    this.records.delete(id);
    return null;
  }
}

/** The part of Bun's RedisClient this store uses. */
export interface RedisCommands {
  send(command: string, args: string[]): Promise<unknown>;
}

function asText(reply: unknown): string | null {
  return typeof reply === 'string' ? reply : null;
}

/** Links shared by every replica. Needs Redis or Valkey 6.2+ (GETDEL). */
export class RedisLinkBackend implements LinkBackend {
  readonly shared = true;

  constructor(
    private readonly redis: RedisCommands,
    private readonly prefix = REDIS_PREFIX,
  ) {}

  async put(id: string, value: string, ttlMs: number): Promise<void> {
    const ttl = String(Math.max(1, Math.ceil(ttlMs)));
    const reply = await this.redis.send('SET', [this.prefix + id, value, 'PX', ttl, 'NX']);
    if (reply !== 'OK') throw new Error('A link record with this ID already exists.');
  }

  async get(id: string): Promise<string | null> {
    return asText(await this.redis.send('GET', [this.prefix + id]));
  }

  async take(id: string): Promise<string | null> {
    return asText(await this.redis.send('GETDEL', [this.prefix + id]));
  }

  async delete(id: string): Promise<boolean> {
    return Number(await this.redis.send('DEL', [this.prefix + id])) > 0;
  }

  async ping(): Promise<void> {
    await this.redis.send('PING', []);
  }
}

interface BunRedisClient extends RedisCommands {
  readonly connected: boolean;
  connect(): Promise<void>;
}

type BunRedisConstructor = new (
  url: string,
  options: { enableOfflineQueue: boolean; connectionTimeout: number; autoReconnect: boolean },
) => BunRedisClient;

/**
 * Connects on demand, so a request fails fast while Redis is down instead of
 * waiting. The client runs with the offline queue and its own reconnect loop
 * off: with Bun's auto-reconnect, `connect()` to an unreachable server stays
 * pending through its whole retry budget (still pending after 12 s, measured
 * on Bun 1.4.5). Instead, the next request makes one new attempt.
 */
export class OnDemandRedis implements RedisCommands {
  private connecting?: Promise<void>;

  constructor(private readonly client: BunRedisClient) {}

  async send(command: string, args: string[]): Promise<unknown> {
    if (!this.client.connected) {
      this.connecting ??= this.client.connect().finally(() => {
        this.connecting = undefined;
      });
      await this.connecting;
    }
    return this.client.send(command, args);
  }
}

const REDIS_PROTOCOLS = new Set(['redis:', 'rediss:', 'valkey:', 'valkeys:']);

/** Memory by default; Redis when GALIOT_REDIS_URL is set, with GALIOT_LINK_KEY. */
export function linkStoreFromEnv(env: NodeJS.ProcessEnv = process.env): {
  links: LinkStore;
  label: string;
  check?: () => Promise<void>;
} {
  const raw = env[REDIS_URL_ENV]?.trim();
  if (!raw) return { links: new LinkStore(new MemoryLinkBackend()), label: 'memory (this process only)' };
  let protocol = '';
  try {
    protocol = new URL(raw).protocol;
  } catch { /* reported below, without the value: it usually carries a password */ }
  if (!REDIS_PROTOCOLS.has(protocol)) {
    throw new Error(`${REDIS_URL_ENV} must be a redis://, rediss://, valkey:// or valkeys:// URL.`);
  }
  const linkKey = env[LINK_KEY_ENV]?.trim();
  if (!linkKey) {
    throw new LinkKeyError(`${REDIS_URL_ENV} needs ${LINK_KEY_ENV}: a secret of at least ${MIN_LINK_KEY_LENGTH} characters, the same on every replica and not stored in Redis (e.g. openssl rand -base64 32).`);
  }
  // Checked before a client exists, so a bad key fails startup at once.
  const keyBytes = linkKeyBytes(linkKey);
  const Client = (globalThis as { Bun?: { RedisClient?: BunRedisConstructor } }).Bun?.RedisClient;
  if (!Client) throw new Error(`${REDIS_URL_ENV} needs the Bun runtime: start the server with bun run server.`);
  const backend = new RedisLinkBackend(new OnDemandRedis(
    new Client(raw, { enableOfflineQueue: false, connectionTimeout: 5_000, autoReconnect: false }),
  ));
  const tls = protocol === 'rediss:' || protocol === 'valkeys:';
  const links = new LinkStore(backend, { key: keyBytes });
  keyBytes.fill(0);
  return {
    links,
    label: `Redis (${tls ? 'TLS' : 'no TLS'}), shared by every replica`,
    check: () => backend.ping(),
  };
}
