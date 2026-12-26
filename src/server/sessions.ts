/**
 * In-memory S3 sessions for the self-hosted server.
 *
 * The browser vault still seals credentials at rest. A session is the only
 * place the secret exists on the server, and only until it expires or the
 * vault locks. Nothing here is written to disk.
 */

import type { EditorWriteCheck } from './editorWriteProbe.ts';

const EDITOR_WRITE_TTL_MS = 10 * 60 * 1000;
const MAX_EDITOR_WRITE_PROBES = 4;
const SESSION_TTL_MS = 15 * 60 * 1000;
const MEDIA_TTL_MS = 60 * 60 * 1000;
const MAX_SESSIONS = 200;
const MAX_MEDIA = 500;
/** One session cannot take the whole process-wide table. */
export const MAX_MEDIA_PER_SESSION = 50;
export const MAX_LINKS_PER_SESSION = 50;

export class SessionStoreCapacityError extends Error {
  constructor(readonly resource: 'sessions' | 'media') {
    super(resource === 'sessions'
      ? 'The server has reached its active session limit. Close a session and try again.'
      : 'The server has reached its active link limit. Revoke a link or close a preview and try again.');
    this.name = 'SessionStoreCapacityError';
  }
}

export interface SessionMaterial {
  verifyEditorWrites?: boolean;
  endpoint: string;
  region: string;
  bucket: string;
  pathStyle: boolean;
  headers: Record<string, string>;
  accessKeyId: string;
  secretAccessKey: string;
  sessionToken?: string;
}

export interface SessionView {
  endpoint: string;
  region: string;
  bucket: string;
  pathStyle: boolean;
  headers: Record<string, string>;
  accessKeyId: string;
  secretAccessKey: string;
  sessionToken?: string;
  /** Stops dispatch when the session or read grant supplying this view ends. */
  signal?: AbortSignal;
  /**
   * Derived SigV4 signing keys for this session or grant only. Non-extractable,
   * bounded by `AwsClient`, and cleared with the secret bytes. Never share it
   * across sessions.
   */
  signingKeys?: Map<string, CryptoKey>;
}

interface SessionRecord {
  id: string;
  abort: AbortController;
  verifyEditorWrites: boolean;
  editorWriteResult?: { check: EditorWriteCheck; expiresAt: number };
  editorWriteProbe?: { abort: AbortController; result: Promise<EditorWriteCheck> };
  endpoint: string;
  region: string;
  bucket: string;
  pathStyle: boolean;
  headers: Record<string, string>;
  accessKeyId: Uint8Array;
  secretAccessKey: Uint8Array;
  sessionToken?: Uint8Array;
  signingKeys: Map<string, CryptoKey>;
  expiresAt: number;
  /** Share and upload links created through this session. Never decremented. */
  linksCreated: number;
}

/**
 * A preview grant: a same-origin URL that an <img>, <video> or PDF viewer can
 * load. It is bound to the issuing session and dies with it (vault lock,
 * idle-out, explicit close), so its credential copy never outlives the
 * session. Share and upload links are a separate store (links.ts) that holds
 * presigned URLs, never these keys.
 */
interface MediaGrant {
  abort: AbortController;
  endpoint: string;
  region: string;
  bucket: string;
  pathStyle: boolean;
  headers: Record<string, string>;
  accessKeyId: Uint8Array;
  secretAccessKey: Uint8Array;
  sessionToken?: Uint8Array;
  signingKeys: Map<string, CryptoKey>;
  key: string;
  versionId?: string;
  expiresAt: number;
  sessionId: string;
}

function encode(value: string): Uint8Array {
  return new TextEncoder().encode(value);
}

function decode(value: Uint8Array): string {
  return new TextDecoder().decode(value);
}

function wipe(value: Uint8Array | undefined): void {
  value?.fill(0);
}

export function newCapabilityId(): string {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  return Buffer.from(bytes).toString('base64url');
}

export class SessionStore {
  private readonly sessions = new Map<string, SessionRecord>();
  private readonly media = new Map<string, MediaGrant>();
  private readonly issuer = newCapabilityId();
  private expiryTimer?: ReturnType<typeof setTimeout>;
  private nextExpiry = Infinity;
  private activeEditorWriteProbes = 0;

  /** Sessions this process holds before it refuses new ones. */
  readonly limit = MAX_SESSIONS;

  constructor(private readonly now: () => number = Date.now) {}

  /** Sessions that are still usable. Reads only: it extends and removes nothing. */
  activeCount(): number {
    const now = this.now();
    let active = 0;
    for (const record of this.sessions.values()) if (record.expiresAt > now) active++;
    return active;
  }

  create(material: SessionMaterial, ttlMs = SESSION_TTL_MS): string {
    this.sweep();
    if (this.sessions.size >= this.limit) throw new SessionStoreCapacityError('sessions');
    const id = newCapabilityId();
    const expiresAt = this.now() + ttlMs;
    this.sessions.set(id, {
      id,
      abort: new AbortController(),
      verifyEditorWrites: material.verifyEditorWrites === true,
      endpoint: material.endpoint,
      region: material.region,
      bucket: material.bucket,
      pathStyle: material.pathStyle,
      headers: { ...material.headers },
      accessKeyId: encode(material.accessKeyId),
      secretAccessKey: encode(material.secretAccessKey),
      sessionToken: material.sessionToken ? encode(material.sessionToken) : undefined,
      signingKeys: new Map(),
      expiresAt,
      linksCreated: 0,
    });
    this.scheduleExpiry(expiresAt);
    return id;
  }

  /** Extends a live session without copying its credentials. */
  touch(id: string, ttlMs = SESSION_TTL_MS): boolean {
    const record = this.sessions.get(id);
    if (!record || record.expiresAt <= this.now()) {
      if (record) this.destroy(id);
      return false;
    }
    record.expiresAt = this.now() + ttlMs;
    this.scheduleExpiry(record.expiresAt);
    return true;
  }

  /** Returns a live view and extends the idle timer. Secrets are copies. */
  use(id: string, ttlMs = SESSION_TTL_MS): SessionView | null {
    if (!this.touch(id, ttlMs)) return null;
    const record = this.sessions.get(id)!;
    return {
      endpoint: record.endpoint,
      region: record.region,
      bucket: record.bucket,
      pathStyle: record.pathStyle,
      headers: record.headers,
      accessKeyId: decode(record.accessKeyId),
      secretAccessKey: decode(record.secretAccessKey),
      sessionToken: record.sessionToken ? decode(record.sessionToken) : undefined,
      signal: record.abort.signal,
      signingKeys: record.signingKeys,
    };
  }

  editorWriteCheck(id: string): EditorWriteCheck | undefined {
    const record = this.sessions.get(id);
    const result = record?.editorWriteResult;
    const now = this.now();
    return record && result && record.expiresAt > now && result.expiresAt > now ? result.check : undefined;
  }

  /** Dedupe by server session (target and credentials), and bound concurrent probes. */
  startEditorWriteCheck(id: string, probe: (signal: AbortSignal) => Promise<EditorWriteCheck>): Promise<EditorWriteCheck | undefined> {
    const record = this.sessions.get(id);
    if (!record?.verifyEditorWrites || record.expiresAt <= this.now()) return Promise.resolve(undefined);
    const cached = this.editorWriteCheck(id);
    if (cached) return Promise.resolve(cached);
    if (record.editorWriteProbe) return record.editorWriteProbe.result;
    if (this.activeEditorWriteProbes >= MAX_EDITOR_WRITE_PROBES) {
      return Promise.resolve({ verified: false, issue: 'Verification is busy. Reopen the editor to try again.' });
    }
    const abort = new AbortController();
    this.activeEditorWriteProbes++;
    const result = Promise.resolve().then(() => probe(abort.signal))
      .catch((): EditorWriteCheck => ({ verified: false, issue: 'The verification test could not finish.' }))
      .then(check => {
        if (!abort.signal.aborted) record.editorWriteResult = { check, expiresAt: this.now() + EDITOR_WRITE_TTL_MS };
        return check;
      }).finally(() => {
        record.editorWriteProbe = undefined;
        this.activeEditorWriteProbes--;
      });
    record.editorWriteProbe = { abort, result };
    return result;
  }

  destroy(id: string): void {
    const record = this.sessions.get(id);
    if (!record) return;
    record.abort.abort();
    record.editorWriteProbe?.abort.abort();
    wipe(record.accessKeyId);
    wipe(record.secretAccessKey);
    wipe(record.sessionToken);
    record.signingKeys.clear();
    this.sessions.delete(id);
    // Preview grants must not outlive the session that minted them.
    for (const [token, grant] of this.media) {
      if (grant.sessionId === id) this.revokeMedia(token);
    }
  }

  /**
   * Counts one link creation against the session. False when the session is
   * gone or has used its allowance; the caller then must not create the link.
   */
  noteLinkCreated(sessionId: string): boolean {
    const record = this.sessions.get(sessionId);
    if (!record || record.expiresAt <= this.now()) return false;
    if (record.linksCreated >= MAX_LINKS_PER_SESSION) return false;
    record.linksCreated++;
    return true;
  }

  /** Revokes a preview grant from its own session, without the operator gate. */
  revokeMediaForSession(sessionId: string, token: string): boolean {
    const grant = this.media.get(token);
    if (!grant || grant.sessionId !== sessionId) return false;
    return this.revokeMedia(token);
  }

  mintMedia(
    sessionId: string,
    key: string,
    opts: { ttlMs?: number; versionId?: string } = {},
  ): string | null {
    this.sweep();
    const session = this.use(sessionId);
    if (!session) return null;
    const ttlMs = opts.ttlMs ?? MEDIA_TTL_MS;
    if (this.media.size >= MAX_MEDIA) throw new SessionStoreCapacityError('media');
    let live = 0;
    for (const grant of this.media.values()) if (grant.sessionId === sessionId) live++;
    if (live >= MAX_MEDIA_PER_SESSION) throw new SessionStoreCapacityError('media');
    const token = this.issuer + '_' + newCapabilityId();
    const expiresAt = this.now() + ttlMs;
    this.media.set(token, {
      abort: new AbortController(),
      endpoint: session.endpoint,
      region: session.region,
      bucket: session.bucket,
      pathStyle: session.pathStyle,
      headers: session.headers,
      accessKeyId: encode(session.accessKeyId),
      secretAccessKey: encode(session.secretAccessKey),
      sessionToken: session.sessionToken ? encode(session.sessionToken) : undefined,
      // A grant owns its own cache: it can outlive neither the session nor a revoke.
      signingKeys: new Map(),
      key,
      versionId: opts.versionId,
      expiresAt,
      sessionId,
    });
    this.scheduleExpiry(expiresAt);
    return token;
  }

  revokeMedia(token: string): boolean {
    const grant = this.media.get(token);
    // Only this process can confirm that a previously consumed or revoked
    // capability it issued is already inactive.
    if (!grant) return token.startsWith(this.issuer + '_');
    grant.abort.abort();
    wipe(grant.accessKeyId);
    wipe(grant.secretAccessKey);
    wipe(grant.sessionToken);
    grant.signingKeys.clear();
    this.media.delete(token);
    return true;
  }

  useMedia(token: string): { session: SessionView; key: string; versionId?: string } | null {
    const grant = this.media.get(token);
    if (!grant || grant.expiresAt <= this.now()) {
      this.revokeMedia(token);
      return null;
    }
    return {
      session: {
        signal: grant.abort.signal,
        endpoint: grant.endpoint,
        region: grant.region,
        bucket: grant.bucket,
        pathStyle: grant.pathStyle,
        headers: grant.headers,
        accessKeyId: decode(grant.accessKeyId),
        secretAccessKey: decode(grant.secretAccessKey),
        sessionToken: grant.sessionToken ? decode(grant.sessionToken) : undefined,
        signingKeys: grant.signingKeys,
      },
      key: grant.key,
      versionId: grant.versionId,
    };
  }

  private scheduleExpiry(at: number): void {
    if (at >= this.nextExpiry) return;
    clearTimeout(this.expiryTimer);
    this.nextExpiry = at;
    this.expiryTimer = setTimeout(() => {
      this.nextExpiry = Infinity;
      this.sweep();
    }, Math.max(0, at - this.now()));
    this.expiryTimer.unref();
  }

  private sweep(): void {
    const now = this.now();
    for (const [id, record] of this.sessions) {
      if (record.expiresAt <= now) this.destroy(id);
      else this.scheduleExpiry(record.expiresAt);
    }
    for (const [token, grant] of this.media) {
      if (grant.expiresAt <= now) this.revokeMedia(token);
      else this.scheduleExpiry(grant.expiresAt);
    }
  }
}
