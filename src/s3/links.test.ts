import { describe, expect, spyOn, test } from 'bun:test';
import { PGlite } from '@electric-sql/pglite';
import { pg_trgm } from '@electric-sql/pglite/contrib/pg_trgm';
import { runMigrations, SCHEMA_VERSION } from '../db/migrations';
import type { AppDB, ConnectionRow } from '../db/client';
import { vaultService } from '../vault/vaultService';
import { createLink, deleteLink, EXPIRY_PRESETS, isExpired, isServerLink, purgeExpiredLinks,
  SHARE_TARGET_QUERY, shareTargetParams, type ShareTarget } from './links';

const PROFILE_ID = '33333333-3333-4333-8333-333333333333';
const SEALED_LINK = { ciphertext: 'sealed-link', iv: 'link-iv' };

async function seededDb(): Promise<PGlite> {
  const db = await PGlite.create(undefined, { extensions: { pg_trgm } });
  await runMigrations(db);
  const now = new Date().toISOString();
  await db.query(
    `INSERT INTO profiles
       (id, name, protocol, endpoint, region, bucket, path_style, encrypted_credentials, created_at, updated_at)
     VALUES ($1, 'test', 's3', 'https://s3.example.com', 'us-east-1', 'archive', false, $2, $3, $4)`,
    [PROFILE_ID, JSON.stringify({ ciphertext: 'abc', iv: 'def' }), now, now],
  );
  return db;
}

/**
 * Inserts a link whose `expires_at` is `offsetMs` from now. `id` is a UUID
 * column, so the human-readable `label` only ever lands in the object key —
 * that is what the assertions below compare on.
 */
async function insertLink(db: PGlite, label: string, offsetMs: number): Promise<void> {
  const now = new Date();
  await db.query(
    `INSERT INTO presigned_history
       (id, profile_id, bucket, key, encrypted_url, link_type, permission, expires_at, created_at)
     VALUES ($1, $2, 'archive', $3, $4, 's3', 'read', $5, $6)`,
    [
      crypto.randomUUID(),
      PROFILE_ID,
      `file-${label}.txt`,
      JSON.stringify({ ciphertext: `sealed-${label}`, iv: 'test-iv' }),
      new Date(now.getTime() + offsetMs).toISOString(),
      now.toISOString(),
    ],
  );
}

const HOUR = 3_600_000;

async function historyRelation(db: PGlite) {
  return (await db.query<{ oid: string; dropped: number }>(`SELECT attrelid::text AS oid,
    COUNT(*) FILTER (WHERE attisdropped)::int AS dropped FROM pg_attribute
    WHERE attrelid = 'public.presigned_history'::regclass GROUP BY attrelid`)).rows[0]!;
}

test('v5 history is replaced with a clean relation containing only legacy metadata', async () => {
  const db = await seededDb();
  try {
    await db.exec(`DROP TABLE presigned_history;
      CREATE TABLE presigned_history (
        id UUID PRIMARY KEY,
        profile_id UUID NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
        bucket TEXT NOT NULL,
        key TEXT NOT NULL,
        url TEXT NOT NULL,
        permission TEXT NOT NULL CHECK (permission IN ('read', 'write')),
        expires_at TIMESTAMPTZ NOT NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      UPDATE _meta SET value = '5' WHERE key = 'schema_version'`);
    const id = crypto.randomUUID();
    const bearer = 'https://archive.s3.example.com/file-legacy.txt?X-Amz-Signature=legacy-fixture';
    await db.query(`INSERT INTO presigned_history (id, profile_id, bucket, key, url, permission, expires_at)
      VALUES ($1, $2, 'archive', 'file-legacy.txt', $3, 'read', NOW() + INTERVAL '1 hour')`,
    [id, PROFILE_ID, bearer]);
    const before = await historyRelation(db);
    await runMigrations(db);
    const after = await historyRelation(db);
    expect(after.oid).not.toBe(before.oid);
    expect(after.dropped).toBe(0);
    await runMigrations(db);
    expect(await historyRelation(db)).toEqual(after);
    const rows = (await db.query<Record<string, unknown>>('SELECT * FROM presigned_history')).rows;
    expect(rows).toEqual([expect.objectContaining({
      id, profile_id: PROFILE_ID, target_identity: null, bucket: 'archive', key: 'file-legacy.txt',
      encrypted_url: null, link_type: 'legacy', permission: 'read',
    })]);
    expect(JSON.stringify(rows)).not.toContain(bearer);
    const columns = await db.query<{ column_name: string }>(`SELECT column_name FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'presigned_history'`);
    expect(columns.rows.map(row => row.column_name)).not.toContain('url');
    await db.query('DELETE FROM profiles WHERE id = $1', [PROFILE_ID]);
    expect((await db.query('SELECT id FROM presigned_history')).rows).toEqual([]);
  } finally {
    await db.close();
  }
});

test('replaces v8 history with a dropped URL column without changing encrypted rows', async () => {
  const db = await seededDb();
  try {
    await db.exec(`ALTER TABLE presigned_history ADD COLUMN url TEXT;
      UPDATE _meta SET value = '8' WHERE key = 'schema_version'`);
    await db.query(`INSERT INTO presigned_history
      (id, profile_id, bucket, key, link_type, permission, expires_at, url)
      VALUES ($1, $2, 'archive', 'file-legacy.txt', 'legacy', 'read', NOW() + INTERVAL '1 hour', $3)`,
    [crypto.randomUUID(), PROFILE_ID, 'https://archive.s3.example.com/file-legacy.txt?signature=fixture']);
    await db.exec('ALTER TABLE presigned_history DROP COLUMN url');
    await insertLink(db, 'sealed', HOUR);
    await db.query("UPDATE presigned_history SET target_identity = 'original-target' WHERE link_type = 's3'");
    const before = await historyRelation(db);
    const history = () => db.query('SELECT * FROM presigned_history ORDER BY id');
    const { rows } = await history();
    expect(before.dropped).toBe(1);

    await runMigrations(db);

    const after = await historyRelation(db);
    expect(after.oid).not.toBe(before.oid);
    expect(after.dropped).toBe(0);
    expect((await history()).rows).toEqual(rows);
    expect((await db.query("SELECT value FROM _meta WHERE key = 'schema_version'")).rows)
      .toEqual([{ value: String(SCHEMA_VERSION) }]);
  } finally {
    await db.close();
  }
});

test('issues against the selected target and rejects route or credential changes before signing', async () => {
  const db = await seededDb();
  const appDb = db as unknown as AppDB;
  const rpc = spyOn(vaultService, 'call');
  const loadProfile = async () => (await db.query<ConnectionRow>('SELECT * FROM profiles')).rows[0]!;
  const loadTarget = async (profile: ConnectionRow) =>
    (await db.query<ShareTarget>(SHARE_TARGET_QUERY, shareTargetParams(profile))).rows[0];
  try {
    const original = await loadProfile();
    const selected = (await loadTarget(original))!;
    expect(selected.target_identity).toMatch(/^[0-9a-f]{64}$/);
    await db.query("UPDATE profiles SET name = 'Renamed', updated_at = NOW()");
    expect(await loadTarget(await loadProfile())).toEqual(selected);

    rpc.mockResolvedValueOnce({ url: 'https://s3.example.com/item?signature=test' });
    rpc.mockResolvedValueOnce({ payload: SEALED_LINK });
    const issued = await createLink(appDb, selected, 'item', 'write', 3600, 's3');
    expect(issued.target_identity).toBe(selected.target_identity);
    expect(rpc).toHaveBeenCalledWith('s3.presignPut', expect.objectContaining({
      key: 'item', credentials: { sealed: { iv: 'def', ciphertext: 'abc' } },
      profile: expect.objectContaining({ bucket: selected.bucket }),
    }));
    expect(rpc).toHaveBeenCalledWith('link.seal', {
      id: issued.id, url: 'https://s3.example.com/item?signature=test',
    });
    expect(issued.encrypted_url).toEqual(SEALED_LINK);
    expect(JSON.stringify(issued)).not.toContain('signature=test');
    rpc.mockClear();

    // Keep updated_at unchanged. Each change affects authority in its own right.
    let previous = selected;
    for (const sql of [
      "UPDATE profiles SET bucket = 'other'",
      "UPDATE profiles SET endpoint = 'https://gateway.example.com'",
      `UPDATE profiles SET custom_headers = '{"x-tenant":"second"}'`,
      `UPDATE profiles SET encrypted_credentials = '{"iv":"replacement","ciphertext":"sealed"}'`,
      "UPDATE profiles SET region = 'us-west-2'",
      'UPDATE profiles SET path_style = NOT path_style',
    ]) {
      await db.exec(sql);
      for (const via of ['server', 's3'] as const) {
        for (const permission of ['read', 'write'] as const) {
          await expect(createLink(appDb, previous, 'item', permission, 3600, via)).rejects.toThrow('select the object again');
        }
      }
      const current = (await loadTarget(await loadProfile()))!;
      expect(current.target_identity).not.toBe(previous.target_identity);
      previous = current;
    }
    expect(rpc).not.toHaveBeenCalled();
    expect((await db.query('SELECT target_identity FROM presigned_history')).rows)
      .toEqual([{ target_identity: selected.target_identity }]);

    // Older vaults can store JSON strings inside either JSONB column.
    await db.query('UPDATE profiles SET custom_headers = to_jsonb($1::text), encrypted_credentials = to_jsonb($2::text)',
      [JSON.stringify({ 'x-tenant': 'legacy' }), JSON.stringify({ iv: 'legacy', ciphertext: 'sealed' })]);
    const legacy = (await loadTarget(await loadProfile()))!;
    rpc.mockResolvedValueOnce({ url: 'https://s3.example.com/item?signature=test' });
    rpc.mockResolvedValueOnce({ payload: SEALED_LINK });
    await createLink(appDb, legacy, 'item', 'read', 3600, 's3');
    expect(rpc).toHaveBeenCalledWith('s3.presignGet', expect.objectContaining({
      credentials: { sealed: { iv: 'legacy', ciphertext: 'sealed' } },
      profile: expect.objectContaining({ headers: { 'x-tenant': 'legacy' } }),
    }));
  } finally {
    rpc.mockRestore();
    await db.close();
  }
});

test('keeps a grant in history until the issuer confirms revocation', async () => {
  const origin = 'https://example.com';
  const path = '/api/s3/media/' + 'a'.repeat(43);
  const db = await seededDb();
  const appDb = db as unknown as AppDB;
  const originalWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');
  Object.defineProperty(globalThis, 'window', { configurable: true, value: { location: new URL(origin) } });
  const network = spyOn(globalThis, 'fetch');
  const rpc = spyOn(vaultService, 'call');
  try {
    expect(isServerLink('https://s3.example.com' + path + '?X-Amz-Signature=test')).toBe(false);
    await insertLink(db, 'grant', HOUR);
    const { rows } = await db.query<{ id: string }>(
      `UPDATE presigned_history SET link_type = 'server' RETURNING id`,
    );
    const id = rows[0]!.id;
    rpc.mockResolvedValueOnce({ url: 'https://s3.example.com' + path });
    await expect(deleteLink(appDb, id)).rejects.toThrow('issuing server');
    expect(network).not.toHaveBeenCalled();
    rpc.mockResolvedValueOnce({ url: origin + path });
    network.mockResolvedValueOnce(Response.json({ result: { revoked: false } }));
    await expect(deleteLink(appDb, id)).rejects.toThrow('kept in history');
    expect(await remainingKeys(db)).toEqual(['file-grant.txt']);
    rpc.mockResolvedValueOnce({ url: origin + path });
    network.mockResolvedValueOnce(Response.json({ result: { revoked: true } }));
    await deleteLink(appDb, id);
    expect(await remainingKeys(db)).toEqual([]);
    expect(rpc.mock.calls.every(([method]) => method === 'link.open')).toBe(true);
  } finally {
    rpc.mockRestore();
    network.mockRestore();
    if (originalWindow) Object.defineProperty(globalThis, 'window', originalWindow);
    else Reflect.deleteProperty(globalThis, 'window');
    await db.close();
  }
});

test('forgets a direct S3 link without decrypting its bearer', async () => {
  const db = await seededDb();
  const rpc = spyOn(vaultService, 'call');
  try {
    await insertLink(db, 'direct', HOUR);
    const id = (await db.query<{ id: string }>('SELECT id FROM presigned_history')).rows[0]!.id;

    await deleteLink(db as unknown as AppDB, id);

    expect(rpc).not.toHaveBeenCalled();
    expect(await remainingKeys(db)).toEqual([]);
  } finally {
    rpc.mockRestore();
    await db.close();
  }
});

test('Markdown share history seals the viewer URL and revokes its underlying read grant', async () => {
  const db = await seededDb();
  const appDb = db as unknown as AppDB;
  const profile = (await db.query<ConnectionRow>('SELECT * FROM profiles')).rows[0]!;
  const target = (await db.query<ShareTarget>(SHARE_TARGET_QUERY, shareTargetParams(profile))).rows[0]!;
  const originalWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');
  const origin = 'https://example.com';
  Object.defineProperty(globalThis, 'window', { configurable: true, value: { location: new URL(origin) } });
  const token = 'a'.repeat(43);
  const path = '/api/s3/media/' + token;
  const viewer = origin + '/?view=markdown#' + token;
  const rpc = spyOn(vaultService, 'call')
    .mockResolvedValueOnce({ url: path, expiresIn: 60 })
    .mockResolvedValueOnce({ payload: SEALED_LINK })
    .mockResolvedValueOnce({ url: viewer });
  const network = spyOn(globalThis, 'fetch').mockResolvedValueOnce(Response.json({ result: { revoked: true } }));
  try {
    const record = await createLink(appDb, target, 'README.md', 'read', 60, 'markdown');
    expect(rpc).toHaveBeenCalledWith('s3.shareLink', expect.objectContaining({ key: 'README.md', expiresIn: 60 }));
    expect(rpc).toHaveBeenCalledWith('link.seal', { id: record.id, url: viewer });
    expect(record.encrypted_url).toEqual(SEALED_LINK);
    expect(record.link_type).toBe('markdown');
    expect(JSON.stringify(record)).not.toContain(token);
    expect(isServerLink(viewer)).toBe(true);
    expect(isServerLink(origin + '/?view=markdown#https://s3.example.com')).toBe(false);
    await deleteLink(appDb, record.id);
    expect(network).toHaveBeenCalledWith(path, expect.objectContaining({ method: 'DELETE' }));
    expect(await remainingKeys(db)).toEqual([]);
  } finally {
    rpc.mockRestore();
    network.mockRestore();
    if (originalWindow) Object.defineProperty(globalThis, 'window', originalWindow);
    else Reflect.deleteProperty(globalThis, 'window');
    await db.close();
  }
});

async function remainingKeys(db: PGlite): Promise<string[]> {
  const res = await db.query<{ key: string }>(`SELECT key FROM presigned_history ORDER BY key`);
  return res.rows.map((row) => row.key);
}

describe('purgeExpiredLinks', () => {
  // This runs on every app boot (src/App.tsx). Expired ciphertext and metadata
  // have no remaining purpose in IndexedDB/OPFS.
  test('deletes only the links that have actually expired', async () => {
    const db = await seededDb();
    await insertLink(db, 'gone-an-hour-ago', -HOUR);
    await insertLink(db, 'gone-long-ago', -7 * 24 * HOUR);
    await insertLink(db, 'still-live', HOUR);

    const purged = await purgeExpiredLinks(db as unknown as AppDB);

    expect(purged).toBe(2);
    expect(await remainingKeys(db)).toEqual(['file-still-live.txt']);
  });

  test('is idempotent — a second boot finds nothing to do', async () => {
    const db = await seededDb();
    await insertLink(db, 'expired', -HOUR);
    await insertLink(db, 'live', HOUR);

    expect(await purgeExpiredLinks(db as unknown as AppDB)).toBe(1);
    expect(await purgeExpiredLinks(db as unknown as AppDB)).toBe(0);
    expect(await remainingKeys(db)).toEqual(['file-live.txt']);
  });

  test('leaves an empty table alone instead of erroring', async () => {
    const db = await seededDb();
    expect(await purgeExpiredLinks(db as unknown as AppDB)).toBe(0);
  });

  test('does not disturb the sealed credentials it sits next to', async () => {
    const db = await seededDb();
    await insertLink(db, 'expired', -HOUR);

    await purgeExpiredLinks(db as unknown as AppDB);

    const profiles = await db.query<{ id: string }>(`SELECT id FROM profiles`);
    expect(profiles.rows).toHaveLength(1);
    expect(profiles.rows[0]?.id).toBe(PROFILE_ID);
  });
});

describe('isExpired', () => {
  test('treats a past expiry as expired and a future one as live', () => {
    expect(isExpired({ expires_at: new Date(Date.now() - 1000).toISOString() })).toBe(true);
    expect(isExpired({ expires_at: new Date(Date.now() + 60_000).toISOString() })).toBe(false);
  });

  test('accepts a Date as well as a string, since PGlite may return either', () => {
    expect(isExpired({ expires_at: new Date(Date.now() - 1000) })).toBe(true);
    expect(isExpired({ expires_at: new Date(Date.now() + 60_000) })).toBe(false);
  });
});

describe('EXPIRY_PRESETS', () => {
  test('the longest link the UI can create is 7 days', () => {
    const seconds = EXPIRY_PRESETS.map((preset) => preset.seconds);
    expect(Math.max(...seconds)).toBe(604_800);
    expect(seconds).toContain(3_600); // 1 hour is the default
    // Guard against a silent bump: a longer-lived bearer is more authority to
    // delegate, so changing this should force a conscious decision here.
    expect(EXPIRY_PRESETS).toHaveLength(3);
  });
});
