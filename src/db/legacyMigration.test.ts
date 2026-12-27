/**
 * Runs the migration against both real engines: PGlite 0.5.17
 * (`pglite-legacy`, PostgreSQL 18) for the old database on a temporary
 * directory, and PGlite 0.6 (PostgreSQL 19) in memory for the new one.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { cpSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import { pg_trgm } from '@electric-sql/pglite/contrib/pg_trgm';
import { runMigrations, SCHEMA_VERSION } from './migrations';
import {
  COPIED_TABLES, DELETE_LEGACY_STORAGE, LEGACY_CLOSE_GRACE_MS, LEGACY_DELETED_AT, LEGACY_MIGRATED_AT, LEGACY_MIGRATION_SKIPPED, LEGACY_SOURCE,
  LegacyMigrationError, VAULT_KEYS, cleanUpLegacyStorage, deleteLegacyStorage, findLegacyDatabase, migrateLegacy, needsMigration,
  isUpgradeEvent, isUpgradeRequest, openLegacyDatabase, runLegacyUpgrade, skipLegacyMigration, upgradeFromLegacy,
  type LegacyDb, type MigrationDb, type UpgradeChannel, type UpgradeEvent, type UpgradeRequest,
} from './legacyMigration';
import type { OpfsDirectoryLike, StorageEnv } from './storage';

const SLOW = 120_000;
/** Long enough for the real old database to open and be read, short enough to keep the test quick. */
const SLOW_ATTEMPT_MS = 4_000;

const PROFILE_A = '11111111-1111-4111-8111-111111111111';
const PROFILE_B = '22222222-2222-4222-8222-222222222222';
const TASK_UP = '33333333-3333-4333-8333-333333333333';
const TASK_DOWN = '44444444-4444-4444-8444-444444444444';
const OWNER = '55555555-5555-4555-8555-555555555555';
const VAULT = {
  salt: 'q83vEjRWeJA=',
  wrapped_dek: '{"iv":"AAECAwQFBgcICQoL","ciphertext":"8J+UkfCfkpw="}',
  vault_generation: '0f6b3c1e-9d2a-4c55-8e77-2b1f4a6d9c30',
  vault_passkey: '{"credentialId":"Y3JlZA","prfSalt":"cHJm","wrappedDek":{"iv":"aXY","ciphertext":"Y3Q"}}',
};

const SEED = `
  INSERT INTO _meta (key, value) VALUES
    ('salt', '${VAULT.salt}'), ('wrapped_dek', '${VAULT.wrapped_dek}'),
    ('vault_generation', '${VAULT.vault_generation}'), ('vault_passkey', '${VAULT.vault_passkey}');
  INSERT INTO profiles (id, name, protocol, endpoint, region, bucket, path_style, network, encrypted_credentials,
                        storage_class, custom_headers, verify_editor_writes, created_at, updated_at) VALUES
    ('${PROFILE_A}', 'Archive', 's3', 'https://s3.example.com', 'us-east-1', 'archive', true, 'server',
     '{"iv":"aXYx","ciphertext":"Y3Qx"}', 'STANDARD_IA', '{"x-amz-meta-team":"ops"}', true,
     '2026-01-02 03:04:05.123456+00', '2026-02-03 04:05:06.654321+00'),
    ('${PROFILE_B}', 'Média ✓ "quoted"', 's3', 'https://bucket.example.com', 'eu-west-1', 'media', false, 'server',
     '{"iv":"aXYy","ciphertext":"Y3Qy"}', NULL, NULL, false,
     '2025-12-31 23:59:59.999999+00', '2026-01-01 00:00:00+00');
  INSERT INTO listing_pages (profile_id, bucket, prefix, generation, profile_revision, page_count, cursors,
                             has_more, capped, malformed)
    VALUES ('${PROFILE_A}', 'archive', 'docs/', nextval('listing_generation_seq'), '1', 1, ARRAY['token'], false, false, false);
  INSERT INTO objects_cache (profile_id, bucket, key, prefix, filename, size, etag, last_modified) VALUES
    ('${PROFILE_A}', 'archive', 'docs/a.txt', 'docs/', 'a.txt', 12, '"e1"', '2026-03-01 10:00:00+00'),
    ('${PROFILE_A}', 'archive', 'docs/b.txt', 'docs/', 'b.txt', 9007199254740993, NULL, NULL);
  INSERT INTO transfer_tasks (id, profile_id, direction, remote_key, local_path, file_size, bytes_transferred, status,
                              speed_bytes_sec, upload_id, upload_fingerprint, owner_id, target_identity, part_size,
                              error_message, created_at, updated_at) VALUES
    ('${TASK_UP}', '${PROFILE_A}', 'upload', 'big/video.mov', NULL, 9007199254740993, 5368709120, 'paused',
     0, 'upload-id-1', 'fp-1', '${OWNER}', 'archive@s3.example.com', 8388608, NULL,
     '2026-04-01 12:00:00.000001+00', '2026-04-01 12:30:00.5+00'),
    ('${TASK_DOWN}', '${PROFILE_B}', 'download', 'media/a.jpg', 'a.jpg', 1024, 1024, 'completed',
     2048, NULL, NULL, NULL, NULL, NULL, 'none', '2026-04-02 08:00:00+00', '2026-04-02 08:00:01+00');
  INSERT INTO transfer_parts (task_id, part_number, start_byte, end_byte, etag, status)
    SELECT '${TASK_UP}', n, (n - 1)::bigint * 8388608, n::bigint * 8388608 - 1,
           CASE WHEN n % 3 = 0 THEN NULL ELSE '"etag-' || n || '"' END,
           CASE WHEN n <= 400 THEN 'completed' ELSE 'pending' END
      FROM generate_series(1, 450) AS n;
  INSERT INTO presigned_history (id, profile_id, target_identity, bucket, key, encrypted_url, link_type, permission,
                                 expires_at, created_at) VALUES
    ('66666666-6666-4666-8666-666666666666', '${PROFILE_A}', 'archive@s3.example.com', 'archive', 'docs/a.txt',
     '{"iv":"aXYz","ciphertext":"Y3Qz"}', 's3', 'read', '2026-12-31 00:00:00+00', '2026-06-01 00:00:00+00'),
    ('77777777-7777-4777-8777-777777777777', '${PROFILE_B}', NULL, 'media', 'media/a.jpg',
     NULL, 'legacy', 'write', '2026-07-01 00:00:00+00', '2026-06-02 00:00:00+00');
`;

let workDir = '';
let seededLegacy = '';
let seededSnapshot: Record<string, string[]> = {};
let counter = 0;

/** Every row of `table` as canonical JSON text, sorted. */
async function tableText(db: Pick<MigrationDb, 'query' | 'exec'>, table: string, columns = '*'): Promise<string[]> {
  await db.exec(`SET TimeZone TO 'UTC'; SET DateStyle TO 'ISO, YMD'`);
  const { rows } = await db.query<{ r: string }>(
    `SELECT row_to_json(t)::text AS r FROM (SELECT ${columns} FROM ${table}) t ORDER BY 1`,
  );
  return rows.map((row) => row.r);
}

async function snapshot(db: Pick<MigrationDb, 'query' | 'exec'>): Promise<Record<string, string[]>> {
  const out: Record<string, string[]> = {};
  for (const table of [...COPIED_TABLES, 'listing_pages', 'objects_cache']) out[table] = await tableText(db, table);
  return out;
}

/** A private copy of the seeded PostgreSQL 18 database. */
function legacyCopy(): string {
  const dir = join(workDir, `legacy-${counter++}`);
  cpSync(seededLegacy, dir, { recursive: true });
  return dir;
}

async function newDatabase(): Promise<PGlite> {
  const db = await PGlite.create(undefined, { extensions: { pg_trgm } });
  await runMigrations(db);
  return db;
}

async function metaValue(db: Pick<MigrationDb, 'query'>, key: string): Promise<string | null> {
  const { rows } = await db.query<{ value: string }>('SELECT value FROM _meta WHERE key = $1', [key]);
  return rows[0]?.value ?? null;
}

async function count(db: Pick<MigrationDb, 'query'>, table: string): Promise<number> {
  const { rows } = await db.query<{ n: number }>(`SELECT count(*)::int AS n FROM ${table}`);
  return rows[0]?.n ?? -1;
}

beforeAll(async () => {
  workDir = mkdtempSync(join(tmpdir(), 'galiot-legacy-migration-'));
  seededLegacy = join(workDir, 'seeded');
  const legacy = await openLegacyDatabase(seededLegacy);
  try {
    const { rows } = await legacy.query<{ v: string }>("SELECT current_setting('server_version_num') AS v");
    expect(Number(rows[0]?.v)).toBeLessThan(190000);
    await runMigrations(legacy as unknown as PGlite);
    await legacy.exec(SEED);
    seededSnapshot = await snapshot(legacy);
  } finally {
    await legacy.close();
  }
}, SLOW);

afterAll(() => {
  if (workDir) rmSync(workDir, { recursive: true, force: true });
});

describe('legacy migration with real engines', () => {
  test('copies every table but the caches, keeps the vault keys, records the source, and leaves the old database as it was', async () => {
    const legacyDir = legacyCopy();
    const newDb = await newDatabase();
    const events: UpgradeEvent[] = [];
    try {
      const { rows } = await newDb.query<{ v: string }>("SELECT current_setting('server_version_num') AS v");
      expect(Number(rows[0]?.v)).toBeGreaterThanOrEqual(190000);
      expect(await needsMigration(newDb, legacyDir)).toBe(true);

      await migrateLegacy({ legacyDataDir: legacyDir, openLegacy: openLegacyDatabase, newDb, report: (e) => events.push(e) });
      expect(events).toEqual([{ phase: 'migrating' }, { phase: 'done' }]);

      // The seed is not empty, so the comparisons below mean something.
      expect(seededSnapshot.profiles).toHaveLength(2);
      expect(seededSnapshot.transfer_tasks).toHaveLength(2);
      expect(seededSnapshot.presigned_history).toHaveLength(2);
      expect(seededSnapshot.listing_pages).toHaveLength(1);
      expect(seededSnapshot.objects_cache).toHaveLength(2);

      const after = await snapshot(newDb);
      for (const table of ['profiles', 'transfer_tasks', 'transfer_parts', 'presigned_history']) {
        expect(after[table]).toEqual(seededSnapshot[table]!);
      }
      expect(after.transfer_parts).toHaveLength(450);
      expect(after.listing_pages).toEqual([]);
      expect(after.objects_cache).toEqual([]);

      for (const key of VAULT_KEYS) expect(await metaValue(newDb, key)).toBe(VAULT[key]);
      expect(await metaValue(newDb, 'schema_version')).toBe(String(SCHEMA_VERSION));
      expect(await metaValue(newDb, LEGACY_SOURCE)).toBe(legacyDir);
      const migratedAt = await metaValue(newDb, LEGACY_MIGRATED_AT);
      expect(migratedAt).not.toBeNull();
      expect(new Date(migratedAt!).toISOString()).toBe(migratedAt!);
      // Nothing else arrived in _meta.
      expect(await count(newDb, '_meta')).toBe(VAULT_KEYS.length + 3);

      // The old database is still there, unchanged, for a rollback.
      const legacy = await openLegacyDatabase(legacyDir);
      try {
        expect(await snapshot(legacy)).toEqual(seededSnapshot);
      } finally {
        await legacy.close();
      }
    } finally {
      await newDb.close();
    }
  }, SLOW);

  test('new rows continue after the copied ones without colliding', async () => {
    const legacyDir = legacyCopy();
    const newDb = await newDatabase();
    try {
      await migrateLegacy({ legacyDataDir: legacyDir, openLegacy: openLegacyDatabase, newDb });
      await newDb.exec(`
        INSERT INTO profiles (id, name, protocol, endpoint, region, bucket, encrypted_credentials)
          VALUES ('88888888-8888-4888-8888-888888888888', 'New', 's3', 'https://s3.example.com', 'r', 'b', '{}');
        INSERT INTO transfer_tasks (id, profile_id, direction, remote_key, file_size, status)
          VALUES ('99999999-9999-4999-8999-999999999999', '${PROFILE_A}', 'upload', 'k', 1, 'queued');
        INSERT INTO transfer_parts (task_id, part_number, start_byte, end_byte, status)
          VALUES ('${TASK_UP}', 451, 0, 1, 'pending');
        INSERT INTO presigned_history (id, profile_id, bucket, key, link_type, permission, expires_at)
          VALUES ('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', '${PROFILE_B}', 'media', 'k', 'legacy', 'read', NOW());
        INSERT INTO objects_cache (profile_id, bucket, key, prefix, filename, size)
          VALUES ('${PROFILE_A}', 'archive', 'docs/a.txt', 'docs/', 'a.txt', 1);
      `);
      expect(await count(newDb, 'profiles')).toBe(3);
      expect(await count(newDb, 'transfer_parts')).toBe(451);
    } finally {
      await newDb.close();
    }
  }, SLOW);

  test('brings a sequence-backed column to the old value so the next insert does not collide', async () => {
    // No copied table uses a sequence in schema 11. Add one to both sides to
    // exercise the setval path the migration takes when one does.
    const legacyDir = legacyCopy();
    const legacy = await openLegacyDatabase(legacyDir);
    try {
      await legacy.exec('ALTER TABLE transfer_parts ADD COLUMN row_no BIGSERIAL UNIQUE');
    } finally {
      await legacy.close();
    }
    const newDb = await newDatabase();
    try {
      await newDb.exec('ALTER TABLE transfer_parts ADD COLUMN row_no BIGSERIAL UNIQUE');
      await migrateLegacy({ legacyDataDir: legacyDir, openLegacy: openLegacyDatabase, newDb });
      const { rows } = await newDb.query<{ row_no: string }>(
        `INSERT INTO transfer_parts (task_id, part_number, start_byte, end_byte, status)
           VALUES ('${TASK_UP}', 451, 0, 1, 'pending') RETURNING row_no::text`,
      );
      expect(rows[0]?.row_no).toBe('451');
    } finally {
      await newDb.close();
    }
  }, SLOW);

  test('a second run does nothing', async () => {
    const legacyDir = legacyCopy();
    const newDb = await newDatabase();
    try {
      expect(await upgradeFromLegacy({ legacyDataDir: legacyDir, openLegacy: openLegacyDatabase, newDb })).toBe(true);
      const before = await snapshot(newDb);
      const migratedAt = await metaValue(newDb, LEGACY_MIGRATED_AT);
      let opened = 0;
      const openLegacy = async (dir: string) => { opened++; return openLegacyDatabase(dir); };
      expect(await needsMigration(newDb, legacyDir)).toBe(false);
      expect(await upgradeFromLegacy({ legacyDataDir: legacyDir, openLegacy, newDb })).toBe(false);
      expect(opened).toBe(0);
      expect(await snapshot(newDb)).toEqual(before);
      expect(await metaValue(newDb, LEGACY_MIGRATED_AT)).toBe(migratedAt);
    } finally {
      await newDb.close();
    }
  }, SLOW);

  test('"Start fresh" and an existing vault both stop the migration', async () => {
    const legacyDir = legacyCopy();
    let opened = 0;
    const openLegacy = async (dir: string) => { opened++; return openLegacyDatabase(dir); };

    const skipped = await newDatabase();
    try {
      await skipLegacyMigration(skipped);
      expect(await metaValue(skipped, LEGACY_MIGRATION_SKIPPED)).not.toBeNull();
      expect(await needsMigration(skipped, legacyDir)).toBe(false);
      expect(await upgradeFromLegacy({ legacyDataDir: legacyDir, openLegacy, newDb: skipped })).toBe(false);
      expect(await count(skipped, 'profiles')).toBe(0);
    } finally {
      await skipped.close();
    }

    const withVault = await newDatabase();
    try {
      await withVault.query("INSERT INTO _meta (key, value) VALUES ('salt', 'bmV3')");
      expect(await needsMigration(withVault, legacyDir)).toBe(false);
      expect(await upgradeFromLegacy({ legacyDataDir: legacyDir, openLegacy, newDb: withVault })).toBe(false);
      expect(await metaValue(withVault, 'salt')).toBe('bmV3');
      expect(await count(withVault, 'profiles')).toBe(0);
    } finally {
      await withVault.close();
    }

    const noLegacy = await newDatabase();
    try {
      expect(await needsMigration(noLegacy, null)).toBe(false);
      expect(await upgradeFromLegacy({ legacyDataDir: null, openLegacy, newDb: noLegacy })).toBe(false);
    } finally {
      await noLegacy.close();
    }
    expect(opened).toBe(0);
  }, SLOW);

  test('an error in the middle of the copy leaves the new database without user rows or the marker', async () => {
    const legacyDir = legacyCopy();
    const newDb = await newDatabase();
    const events: UpgradeEvent[] = [];
    let closed = 0;
    const openLegacy = async (dir: string): Promise<LegacyDb> => {
      const legacy = await openLegacyDatabase(dir);
      const close = legacy.close.bind(legacy);
      legacy.close = async () => { closed++; await close(); };
      return legacy;
    };
    // Profiles go in first; the failure comes at the next table.
    const failing: MigrationDb = {
      query: (sql, params) => newDb.query(sql, params),
      exec: (sql) => newDb.exec(sql),
      transaction: (callback) => newDb.transaction((tx) => callback({
        query: async (sql, params) => {
          if (sql.startsWith('INSERT INTO "transfer_tasks"')) throw new Error('Simulated disk full');
          return tx.query(sql, params);
        },
        exec: (sql) => tx.exec(sql),
      })),
    };
    try {
      const error = await migrateLegacy({ legacyDataDir: legacyDir, openLegacy, newDb: failing, report: (e) => events.push(e) })
        .then(() => null, (err: unknown) => err);
      expect(error).toBeInstanceOf(LegacyMigrationError);
      expect((error as LegacyMigrationError).detail).toContain('Simulated disk full');
      expect(events.map((e) => e.phase)).toEqual(['migrating', 'failed']);
      expect(closed).toBe(1);

      for (const table of COPIED_TABLES) {
        if (table !== '_meta') expect(await count(newDb, table)).toBe(0);
      }
      const { rows } = await newDb.query<{ key: string }>('SELECT key FROM _meta ORDER BY key');
      expect(rows.map((row) => row.key)).toEqual(['schema_version']);
      // The next load tries again.
      expect(await needsMigration(newDb, legacyDir)).toBe(true);
    } finally {
      await newDb.close();
    }
  }, SLOW);

  test('a column whose type differs between the two databases stops the copy', async () => {
    const legacyDir = legacyCopy();
    const newDb = await newDatabase();
    try {
      await newDb.exec('ALTER TABLE presigned_history ALTER COLUMN bucket TYPE VARCHAR(200)');
      await expect(migrateLegacy({ legacyDataDir: legacyDir, openLegacy: openLegacyDatabase, newDb }))
        .rejects.toThrow(/Column types changed in presigned_history: bucket text -> character varying\(200\)/);
      expect(await count(newDb, 'profiles')).toBe(0);
      expect(await metaValue(newDb, LEGACY_MIGRATED_AT)).toBeNull();
    } finally {
      await newDb.close();
    }
  }, SLOW);

  test('an old database at an earlier schema is brought to the current one first', async () => {
    const legacyDir = legacyCopy();
    const legacy = await openLegacyDatabase(legacyDir);
    try {
      await legacy.exec("UPDATE _meta SET value = '10' WHERE key = 'schema_version'");
    } finally {
      await legacy.close();
    }
    const newDb = await newDatabase();
    try {
      await migrateLegacy({ legacyDataDir: legacyDir, openLegacy: openLegacyDatabase, newDb });
      expect(await metaValue(newDb, 'schema_version')).toBe(String(SCHEMA_VERSION));
      expect(await count(newDb, 'transfer_parts')).toBe(450);
    } finally {
      await newDb.close();
    }
  }, SLOW);

  test('an old database held by another tab fails with the conflict in its detail', async () => {
    const newDb = await newDatabase();
    const events: UpgradeEvent[] = [];
    try {
      const openLegacy = async (): Promise<LegacyDb> => {
        throw new DOMException('Access handle is already open', 'NoModificationAllowedError');
      };
      const error = await migrateLegacy({ legacyDataDir: 'opfs-ahp://galiot', openLegacy, newDb, report: (e) => events.push(e) })
        .then(() => null, (err: unknown) => err);
      expect(error).toBeInstanceOf(LegacyMigrationError);
      expect((error as LegacyMigrationError).reason).toBe('The old local database could not be opened.');
      expect((error as LegacyMigrationError).detail).toContain('NoModificationAllowedError');
      expect(events.at(-1)).toMatchObject({ phase: 'failed', detail: expect.stringContaining('NoModificationAllowedError') });
      expect(await needsMigration(newDb, 'opfs-ahp://galiot')).toBe(true);
    } finally {
      await newDb.close();
    }
  }, SLOW);
});

/** The worker's end of the upgrade channel, with the tabs' side driven by the test. */
function workerChannel(): UpgradeChannel & { posted: UpgradeEvent[]; send(request: UpgradeRequest): void; listeners: number } {
  const listeners = new Set<(request: UpgradeRequest) => void>();
  const posted: UpgradeEvent[] = [];
  return {
    posted,
    get listeners() { return listeners.size; },
    post: (event) => { posted.push(event); },
    onRequest: (listener) => {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    send: (request) => { for (const listener of [...listeners]) listener(request); },
  };
}

/** Waits until `check` holds, polling the event loop. */
async function until(check: () => boolean, polls = 500): Promise<void> {
  for (let i = 0; i < polls && !check(); i++) await new Promise((resolve) => setTimeout(resolve, 5));
  expect(check()).toBe(true);
}

describe('upgrade channel', () => {
  test('a failed migration stays pending until "Start fresh", then records it and tells every tab to reload', async () => {
    const newDb = await newDatabase();
    const channel = workerChannel();
    try {
      const openLegacy = async (): Promise<LegacyDb> => { throw new Error('The old engine could not start'); };
      // Assigned in a callback, so keep TypeScript from narrowing it to null.
      let outcome = null as string | null;
      const run = runLegacyUpgrade({ legacyDataDir: 'idb://galiot', openLegacy, newDb, channel })
        .then((result) => { outcome = result; });

      await until(() => channel.posted.some((event) => event.phase === 'failed'));
      expect(channel.posted).toEqual([
        { phase: 'migrating' },
        { phase: 'failed', reason: 'The old local database could not be opened.', detail: 'Error: The old engine could not start' },
      ]);
      // A tab that opens now asks for the phase and is told about the failure.
      channel.send({ request: 'status' });
      expect(channel.posted.at(-1)).toMatchObject({ phase: 'failed' });
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(outcome).toBeNull();
      expect(await metaValue(newDb, LEGACY_MIGRATION_SKIPPED)).toBeNull();

      channel.send({ request: 'skip' });
      await run;
      expect(outcome).toBe('skipped');
      expect(channel.posted.at(-1)).toEqual({ phase: 'reload' });
      expect(await metaValue(newDb, LEGACY_MIGRATION_SKIPPED)).not.toBeNull();
      expect(await needsMigration(newDb, 'idb://galiot')).toBe(false);
      expect(channel.listeners).toBe(0);
    } finally {
      await newDb.close();
    }
  }, SLOW);

  test('a skip request before any failure is ignored', async () => {
    const legacyDir = legacyCopy();
    const newDb = await newDatabase();
    const channel = workerChannel();
    try {
      const openLegacy = async (dir: string) => {
        channel.send({ request: 'skip' });
        return openLegacyDatabase(dir);
      };
      expect(await runLegacyUpgrade({ legacyDataDir: legacyDir, openLegacy, newDb, channel })).toBe('migrated');
      expect(channel.posted).toEqual([{ phase: 'migrating' }, { phase: 'done' }]);
      expect(await metaValue(newDb, LEGACY_MIGRATION_SKIPPED)).toBeNull();
      expect(await metaValue(newDb, LEGACY_MIGRATED_AT)).not.toBeNull();
    } finally {
      await newDb.close();
    }
  }, SLOW);

  const HELD = () => new DOMException('Access handle is already open', 'NoModificationAllowedError');

  /** Runs the upgrade against an old database that cannot be opened, until its failure is posted. */
  async function failedUpgrade(channel: ReturnType<typeof workerChannel>, newDb: MigrationDb) {
    const state = { opens: 0, outcome: null as string | null };
    const openLegacy = async (): Promise<LegacyDb> => {
      state.opens++;
      throw HELD();
    };
    const run = runLegacyUpgrade({ legacyDataDir: 'opfs-ahp://galiot', openLegacy, newDb, channel })
      .then((result) => { state.outcome = result; });
    await until(() => channel.posted.some((event) => event.phase === 'failed'));
    return { state, run };
  }

  test('a retry after a failure reloads every tab and does not migrate again in this worker', async () => {
    const newDb = await newDatabase();
    const channel = workerChannel();
    try {
      const { state } = await failedUpgrade(channel, newDb);
      expect(channel.posted.map((event) => event.phase)).toEqual(['migrating', 'failed']);

      channel.send({ request: 'retry' });
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(channel.posted.map((event) => event.phase)).toEqual(['migrating', 'failed', 'reload']);
      // The worker's open of the old database ran once, and init is not resolved
      // with an unmigrated database: the reload ends this worker.
      expect(state.opens).toBe(1);
      expect(state.outcome).toBeNull();
      expect(channel.listeners).toBe(1);
      expect(await metaValue(newDb, LEGACY_MIGRATION_SKIPPED)).toBeNull();
      expect(await needsMigration(newDb, 'opfs-ahp://galiot')).toBe(true);
    } finally {
      await newDb.close();
    }
  }, SLOW);

  test('a duplicate retry, and a skip, after the reload was posted are ignored', async () => {
    const newDb = await newDatabase();
    const channel = workerChannel();
    try {
      const { state } = await failedUpgrade(channel, newDb);
      channel.send({ request: 'retry' });
      channel.send({ request: 'retry' });
      channel.send({ request: 'skip' });
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(channel.posted.filter((event) => event.phase === 'reload')).toHaveLength(1);
      expect(state.opens).toBe(1);
      expect(state.outcome).toBeNull();
      expect(await metaValue(newDb, LEGACY_MIGRATION_SKIPPED)).toBeNull();
    } finally {
      await newDb.close();
    }
  }, SLOW);

  test('a retry before any failure is ignored, and does not carry over to the failure', async () => {
    const newDb = await newDatabase();
    const channel = workerChannel();
    try {
      let opens = 0;
      const openLegacy = async (): Promise<LegacyDb> => {
        opens++;
        channel.send({ request: 'retry' });
        throw HELD();
      };
      let outcome = null as string | null;
      const run = runLegacyUpgrade({ legacyDataDir: 'opfs-ahp://galiot', openLegacy, newDb, channel })
        .then((result) => { outcome = result; });
      await until(() => channel.posted.some((event) => event.phase === 'failed'));
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(channel.posted.map((event) => event.phase)).toEqual(['migrating', 'failed']);
      expect(opens).toBe(1);
      expect(outcome).toBeNull();
      // The worker is still waiting for a real request.
      channel.send({ request: 'skip' });
      await run;
      expect(outcome).toBe('skipped');
    } finally {
      await newDb.close();
    }
  }, SLOW);

  test('a retry before the migration starts is ignored when the migration then succeeds', async () => {
    const legacyDir = legacyCopy();
    const newDb = await newDatabase();
    const channel = workerChannel();
    try {
      const openLegacy = async (dir: string) => {
        channel.send({ request: 'retry' });
        return openLegacyDatabase(dir);
      };
      expect(await runLegacyUpgrade({ legacyDataDir: legacyDir, openLegacy, newDb, channel })).toBe('migrated');
      expect(channel.posted).toEqual([{ phase: 'migrating' }, { phase: 'done' }]);
    } finally {
      await newDb.close();
    }
  }, SLOW);

  test('a skip after a failure still records "Start fresh" and reloads every tab', async () => {
    const newDb = await newDatabase();
    const channel = workerChannel();
    try {
      const { state, run } = await failedUpgrade(channel, newDb);
      channel.send({ request: 'skip' });
      await run;
      expect(state.outcome).toBe('skipped');
      expect(channel.posted.at(-1)).toEqual({ phase: 'reload' });
      expect(await metaValue(newDb, LEGACY_MIGRATION_SKIPPED)).not.toBeNull();
      expect(channel.listeners).toBe(0);
    } finally {
      await newDb.close();
    }
  }, SLOW);

  test('a retry ends the worker once, after posting reload; a skip does not', async () => {
    for (const request of ['retry', 'skip'] as const) {
      const newDb = await newDatabase();
      const channel = workerChannel();
      try {
        const closed: string[][] = [];
        const openLegacy = async (): Promise<LegacyDb> => { throw HELD(); };
        runLegacyUpgrade({
          legacyDataDir: 'opfs-ahp://galiot', openLegacy, newDb, channel,
          closeWorker: () => { closed.push(channel.posted.map((event) => event.phase)); },
        }).catch(() => {});
        await until(() => channel.posted.some((event) => event.phase === 'failed'));
        channel.send({ request });
        channel.send({ request: 'retry' });
        await new Promise((resolve) => setTimeout(resolve, 30));
        if (request === 'retry') {
          // Called once, with `reload` already posted.
          expect(closed).toEqual([['migrating', 'failed', 'reload']]);
        } else {
          expect(closed).toEqual([]);
          expect(channel.posted.at(-1)).toEqual({ phase: 'reload' });
        }
      } finally {
        await newDb.close();
      }
    }
  }, SLOW);

  test('an attempt that never settles is reported as a timeout failure, and a retry then ends the worker', async () => {
    const newDb = await newDatabase();
    const channel = workerChannel();
    try {
      let closed = 0;
      const openLegacy = (): Promise<LegacyDb> => new Promise(() => {});
      runLegacyUpgrade({
        legacyDataDir: 'opfs-ahp://galiot', openLegacy, newDb, channel, timeoutMs: 40, closeWorker: () => { closed++; },
      }).catch(() => {});
      await until(() => channel.posted.some((event) => event.phase === 'failed'));
      expect(channel.posted).toEqual([
        { phase: 'migrating' },
        {
          phase: 'failed',
          reason: 'The upgrade did not finish in time. Close your other Galiot tabs, then retry.',
          detail: 'timeout',
        },
      ]);
      // A tab that opens now is told about the failure.
      channel.send({ request: 'status' });
      expect(channel.posted.at(-1)).toMatchObject({ phase: 'failed', detail: 'timeout' });
      channel.send({ request: 'retry' });
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(channel.posted.at(-1)).toEqual({ phase: 'reload' });
      expect(closed).toBe(1);
    } finally {
      await newDb.close();
    }
  }, SLOW);

  /** A stand-in for the old database: a seeded database of the current engine, which opens in milliseconds. */
  async function seededStandIn(): Promise<LegacyDb> {
    const db = await newDatabase();
    await db.exec(SEED);
    return db as unknown as LegacyDb;
  }

  /**
   * `newDb` whose statements in the copy each take `delayMs` longer: every one,
   * or with `only`, just those that match it. With `hang`, the statement after
   * the first `hang.after` waits for `hang.gate`, and `hang.reached` is set.
   */
  function slowCopy(
    real: PGlite,
    delayMs: number,
    { only, hang }: { only?: RegExp; hang?: { after: number; gate: Promise<void>; reached?: boolean } } = {},
  ): MigrationDb {
    let statements = 0;
    const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
    return {
      query: (sql, params) => real.query(sql, params),
      exec: (sql) => real.exec(sql),
      transaction: (callback) => real.transaction((tx) => callback({
        query: async (sql, params) => {
          statements++;
          if (hang && statements > hang.after) {
            hang.reached = true;
            await hang.gate;
          }
          if (!only || only.test(sql)) await sleep(delayMs);
          return tx.query(sql, params);
        },
        exec: (sql) => tx.exec(sql),
      })),
    };
  }

  test('a migration that keeps making progress is not timed out, however long it takes in total', async () => {
    const real = await newDatabase();
    const channel = workerChannel();
    try {
      // The margins must hold on a slow runner. The stand-in opens before the
      // clock starts, so only the upgrade is timed. Only INSERTs are slowed, and
      // each is followed at once by a progress call, so no quiet stretch holds
      // two delays. The seed makes 9 INSERTs (7 copy batches, the schema version
      // and the migration marker): about 2.7 s in all, well over timeoutMs. The
      // longest quiet stretch is one delay plus a few queries (under 20 ms
      // here): under half of timeoutMs on a runner 5 times slower.
      const timeoutMs = 1_500;
      const newDb = slowCopy(real, 300, { only: /^\s*INSERT/i });
      const preparedStandIn = await seededStandIn();
      const started = Date.now();
      const run = runLegacyUpgrade({
        legacyDataDir: 'opfs-ahp://galiot', openLegacy: async () => preparedStandIn, newDb, channel, timeoutMs,
      });
      // After a (wrong) timeout the worker waits for a request, so stop waiting on a failure.
      const outcome = await Promise.race([
        run,
        new Promise<string>((resolve) => {
          const poll = setInterval(() => {
            if (channel.posted.some((event) => event.phase === 'failed')) resolve('failed');
          }, 5);
          void run.finally(() => clearInterval(poll));
        }),
      ]);
      expect(Date.now() - started).toBeGreaterThan(timeoutMs);
      expect(outcome).toBe('migrated');
      expect(channel.posted).toEqual([{ phase: 'migrating' }, { phase: 'done' }]);
      expect(await metaValue(real, LEGACY_MIGRATED_AT)).not.toBeNull();
      expect(await count(real, 'transfer_parts')).toBe(450);
    } finally {
      await real.close();
    }
  }, SLOW);

  test('a migration whose progress stops is timed out after the quiet period, and nothing is committed', async () => {
    const real = await newDatabase();
    const channel = workerChannel();
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => { release = resolve; });
    try {
      // The stand-in opens before the clock starts, so the quiet period that
      // times out is the hang, not a slow start. Before the hang, the longest
      // stretch without progress is the read of the old database or the six
      // 10 ms statements that open the copy (under 100 ms here): far under
      // timeoutMs on a runner 5 times slower.
      const timeoutMs = 400;
      // Progress arrives for a while, then the copy hangs mid-way.
      const hang = { after: 6, gate, reached: false };
      const newDb = slowCopy(real, 10, { hang });
      const preparedStandIn = await seededStandIn();
      const started = Date.now();
      runLegacyUpgrade({
        legacyDataDir: 'opfs-ahp://galiot', openLegacy: async () => preparedStandIn, newDb, channel, timeoutMs,
      }).catch(() => {});
      await until(() => channel.posted.some((event) => event.phase === 'failed'), 1_000);
      // The copy was under way and stalled when the deadline passed.
      expect(hang.reached).toBe(true);
      // The deadline counted from the last progress, so it is not the first one.
      expect(Date.now() - started).toBeGreaterThanOrEqual(timeoutMs);
      expect(channel.posted).toEqual([
        { phase: 'migrating' },
        {
          phase: 'failed',
          reason: 'The upgrade did not finish in time. Close your other Galiot tabs, then retry.',
          detail: 'timeout',
        },
      ]);
      release();
      await new Promise((resolve) => setTimeout(resolve, 300));
      // The abandoned copy stopped and rolled back.
      expect(await metaValue(real, LEGACY_MIGRATED_AT)).toBeNull();
      expect(await count(real, 'profiles')).toBe(0);
      expect(channel.posted.map((event) => event.phase)).toEqual(['migrating', 'failed']);
    } finally {
      release();
      await real.close();
    }
  }, SLOW);

  test('an attempt that settles after its timeout posts nothing and changes nothing', async () => {
    const legacyDir = legacyCopy();
    const newDb = await newDatabase();
    const channel = workerChannel();
    try {
      let release: () => void = () => {};
      const gate = new Promise<void>((resolve) => { release = resolve; });
      let legacyClosed = false;
      const openLegacy = async (dir: string): Promise<LegacyDb> => {
        await gate;
        const legacy = await openLegacyDatabase(dir);
        const close = legacy.close.bind(legacy);
        legacy.close = async () => { legacyClosed = true; await close(); };
        return legacy;
      };
      let outcome = null as string | null;
      runLegacyUpgrade({ legacyDataDir: legacyDir, openLegacy, newDb, channel, timeoutMs: 40 })
        .then((result) => { outcome = result; });
      await until(() => channel.posted.some((event) => event.phase === 'failed'));
      const before = channel.posted.length;
      release();
      await until(() => legacyClosed);
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(channel.posted).toHaveLength(before);
      expect(channel.posted.at(-1)).toMatchObject({ phase: 'failed', detail: 'timeout' });
      expect(outcome).toBeNull();
      expect(await metaValue(newDb, LEGACY_MIGRATED_AT)).toBeNull();
      expect(await count(newDb, 'profiles')).toBe(0);
    } finally {
      await newDb.close();
    }
  }, SLOW);

  test('an attempt that timed out while copying rolls the copy back instead of committing it', async () => {
    const legacyDir = legacyCopy();
    const real = await newDatabase();
    const channel = workerChannel();
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => { release = resolve; });
    try {
      // Holds the copy back until the timeout has been reported.
      const newDb: MigrationDb = {
        query: (sql, params) => real.query(sql, params),
        exec: (sql) => real.exec(sql),
        transaction: (callback) => real.transaction(async (tx) => {
          await gate;
          return callback(tx);
        }),
      };
      runLegacyUpgrade({ legacyDataDir: legacyDir, openLegacy: openLegacyDatabase, newDb, channel, timeoutMs: SLOW_ATTEMPT_MS })
        .catch(() => {});
      await until(() => channel.posted.some((event) => event.phase === 'failed'), 4_000);
      expect(channel.posted.at(-1)).toMatchObject({ phase: 'failed', detail: 'timeout' });
      release();
      await new Promise((resolve) => setTimeout(resolve, 1500));
      expect(await metaValue(real, LEGACY_MIGRATED_AT)).toBeNull();
      expect(await count(real, 'profiles')).toBe(0);
      expect(channel.posted.map((event) => event.phase)).toEqual(['migrating', 'failed']);
    } finally {
      // A held transaction would block close() if an assertion failed above.
      release();
      await real.close();
    }
  }, SLOW);

  test('nothing is posted when there is nothing to migrate', async () => {
    const newDb = await newDatabase();
    const channel = workerChannel();
    try {
      expect(await runLegacyUpgrade({ legacyDataDir: null, openLegacy: openLegacyDatabase, newDb, channel })).toBe('not-needed');
      expect(channel.posted).toEqual([]);
      expect(channel.listeners).toBe(0);
    } finally {
      await newDb.close();
    }
  }, SLOW);

  test('only well-formed messages count', () => {
    expect(isUpgradeEvent({ phase: 'migrating' })).toBe(true);
    expect(isUpgradeEvent({ phase: 'failed', reason: 'r', detail: '' })).toBe(true);
    expect(isUpgradeEvent({ phase: 'failed', reason: 'r' })).toBe(false);
    expect(isUpgradeEvent({ phase: 'other' })).toBe(false);
    expect(isUpgradeEvent(null)).toBe(false);
    expect(isUpgradeRequest({ request: 'skip' })).toBe(true);
    expect(isUpgradeRequest({ request: 'status' })).toBe(true);
    expect(isUpgradeRequest({ request: 'retry' })).toBe(true);
    expect(isUpgradeRequest({ request: 'delete' })).toBe(false);
    expect(isUpgradeRequest('skip')).toBe(false);
  });
});

/**
 * Minimal OPFS root: a directory per name, optionally with PGlite's state file.
 * An Error in place of the state text makes reading that file throw it.
 */
function opfsRoot(entries: Record<string, string | Error | null>, lastModified?: number): OpfsDirectoryLike & { removed: string[] } {
  const removed: string[] = [];
  const missing = () => Promise.reject(new DOMException('Missing', 'NotFoundError'));
  return {
    removed,
    getDirectoryHandle: async (name: string) => {
      if (!(name in entries)) return missing();
      const state = entries[name];
      return {
        getDirectoryHandle: missing,
        getFileHandle: async (file: string) => (file === 'state.txt' && state !== null && state !== undefined
          ? {
            getFile: async () => {
              if (typeof state !== 'string') throw state;
              return { text: async () => state, lastModified };
            },
          }
          : missing()),
        removeEntry: async () => {},
      };
    },
    getFileHandle: missing,
    removeEntry: async (name: string) => { removed.push(name); },
  } as OpfsDirectoryLike & { removed: string[] };
}

function storageEnv(root: OpfsDirectoryLike | null, idbNames: string[]): StorageEnv<unknown> {
  return {
    getOpfsRoot: async () => root,
    listIdbDatabases: async () => idbNames.map((name) => ({ name })),
    idbMarker: null,
    syncAccessHandles: true,
    create: async () => { throw new Error('detection must not open a database'); },
  };
}

describe('finding the old database', () => {
  test('finds it on OPFS or IndexedDB without opening it, and prefers a finished OPFS database', async () => {
    const finished = '{"root":{"children":{"PG_VERSION":{}}}}';
    expect(await findLegacyDatabase(storageEnv(opfsRoot({}), []))).toBeNull();
    expect(await findLegacyDatabase(storageEnv(opfsRoot({ galiot: finished }), []))).toBe('opfs-ahp://galiot');
    expect(await findLegacyDatabase(storageEnv(opfsRoot({}), ['/pglite/galiot']))).toBe('idb://galiot');
    expect(await findLegacyDatabase(storageEnv(null, ['/pglite/galiot']))).toBe('idb://galiot');
    expect(await findLegacyDatabase(storageEnv(opfsRoot({ galiot: finished }), ['/pglite/galiot']))).toBe('opfs-ahp://galiot');
    // Both exist but the OPFS one never finished initdb: the IndexedDB copy holds the data.
    expect(await findLegacyDatabase(storageEnv(opfsRoot({ galiot: '{"root":{"children":{}}}' }), ['/pglite/galiot'])))
      .toBe('idb://galiot');
    // The new database's own location is not mistaken for the old one.
    expect(await findLegacyDatabase(storageEnv(opfsRoot({ 'galiot-pg19': finished }), ['/pglite/galiot-pg19']))).toBeNull();
  });

  test('skips an OPFS-only old directory whose initdb never finished', async () => {
    // What v0.6.3 left in Safari: a state file, but no database and so no data.
    const logs: string[] = [];
    const env = { ...storageEnv(opfsRoot({ galiot: '{"root":{"children":{}}}' }), []), log: (m: string) => { logs.push(m); } };
    expect(await findLegacyDatabase(env)).toBeNull();
    expect(logs).toEqual(['The old OPFS database never finished its setup; nothing to migrate.']);
    const emptyPool = '{"root":{"type":"directory","children":{}},"pool":[]}';
    expect(await findLegacyDatabase(storageEnv(opfsRoot({ galiot: emptyPool }), []))).toBeNull();
  });

  test('keeps an OPFS-only old directory whose state file cannot be read', async () => {
    // An old tab may hold it; the upgrade must reach the conflict path, not skip the data.
    const held = new DOMException('Held by another tab', 'NoModificationAllowedError');
    expect(await findLegacyDatabase(storageEnv(opfsRoot({ galiot: held }), []))).toBe('opfs-ahp://galiot');
  });

  test('an unfinished OPFS-only old directory needs no upgrade and never opens the old engine', async () => {
    const newDb = await newDatabase();
    const channel = workerChannel();
    try {
      const legacyDataDir = await findLegacyDatabase(storageEnv(opfsRoot({ galiot: '{"root":{"children":{}}}' }), []));
      const openLegacy = async (): Promise<LegacyDb> => { throw new Error('the old engine must not be opened'); };
      expect(await runLegacyUpgrade({ legacyDataDir, openLegacy, newDb, channel })).toBe('not-needed');
      expect(channel.posted).toEqual([]);
    } finally {
      await newDb.close();
    }
  }, SLOW);
});

describe('deleting the old database', () => {
  const FINISHED = '{"root":{"children":{"PG_VERSION":{}}},"pool":[]}';
  const UNFINISHED = '{"root":{"type":"directory","children":{}},"pool":[]}\n{"opp":"createPoolFile","args":["a"]}';
  const MIGRATED = { [LEGACY_MIGRATED_AT]: '2026-12-05T00:00:00.000Z' };
  const MIGRATED_MS = Date.parse(MIGRATED[LEGACY_MIGRATED_AT]);

  /** The `_meta` statements the deletion uses, on a plain map. */
  function metaDb(entries: Record<string, string>): Pick<MigrationDb, 'query'> & { meta: Map<string, string> } {
    const meta = new Map(Object.entries(entries));
    return {
      meta,
      query: async <T>(sql: string, params: unknown[] = []) => {
        const args = params.map(String);
        if (sql.startsWith('SELECT')) {
          return { rows: args.filter((key) => meta.has(key)).map((key) => ({ key, value: meta.get(key) })) as T[] };
        }
        const [key = '', value = ''] = args;
        if (!meta.has(key)) meta.set(key, value);
        return { rows: [] };
      },
    };
  }

  /** Old storage last written at `lastWrite`: by default, while the migration closed it. */
  function storage(entries: Record<string, string | Error | null> = {}, lastWrite: number | null = MIGRATED_MS + 2_000) {
    const root = opfsRoot(entries, lastWrite ?? undefined);
    const deletedIdb: string[] = [];
    const logs: string[] = [];
    return {
      root, deletedIdb, logs,
      deps: {
        getOpfsRoot: async () => root,
        idbLastWrite: async () => lastWrite,
        deleteIdbDatabase: async (name: string) => { deletedIdb.push(name); },
        log: (message: string) => { logs.push(message); },
      },
    };
  }

  test('deletes legacy storage by default', () => {
    expect(DELETE_LEGACY_STORAGE).toBe(true);
  });

  test('refuses without legacy_migrated_at, then deletes once, in the real database', async () => {
    const newDb = await newDatabase();
    try {
      const { root, deps } = storage({ galiot: FINISHED, 'galiot-pg19': FINISHED });
      expect(await deleteLegacyStorage(newDb, deps)).toBe(false);
      await skipLegacyMigration(newDb);
      expect(await deleteLegacyStorage(newDb, deps)).toBe(false);
      expect(root.removed).toEqual([]);

      await newDb.query(`INSERT INTO _meta (key, value) VALUES ('${LEGACY_MIGRATED_AT}', '2026-12-05T00:00:00.000Z'),
        ('${LEGACY_SOURCE}', 'opfs-ahp://galiot')`);
      expect(await deleteLegacyStorage(newDb, deps)).toBe(true);
      expect(root.removed).toEqual(['galiot']);
      expect(await metaValue(newDb, LEGACY_DELETED_AT)).not.toBeNull();
      expect(await deleteLegacyStorage(newDb, deps)).toBe(false);
      expect(root.removed).toEqual(['galiot']);
    } finally {
      await newDb.close();
    }
  }, SLOW);

  test('deletes only the copy that was migrated, never the other backend', async () => {
    const opfs = storage({ galiot: FINISHED });
    expect(await deleteLegacyStorage(metaDb({ ...MIGRATED, [LEGACY_SOURCE]: 'opfs-ahp://galiot' }), opfs.deps)).toBe(true);
    expect(opfs.root.removed).toEqual(['galiot']);
    expect(opfs.deletedIdb).toEqual([]);

    const idb = storage({ galiot: FINISHED });
    expect(await deleteLegacyStorage(metaDb({ ...MIGRATED, [LEGACY_SOURCE]: 'idb://galiot' }), idb.deps)).toBe(true);
    expect(idb.root.removed).toEqual([]);
    expect(idb.deletedIdb).toEqual(['/pglite/galiot']);
  });

  test('keeps an old database that was used again after its migration', async () => {
    // Back to 0.6 on a server rollback, changes there, then this build. The
    // record is the one 0.7 to 0.10 wrote, so existing users are covered.
    for (const source of ['opfs-ahp://galiot', 'idb://galiot']) {
      const { root, deletedIdb, logs, deps } = storage({ galiot: FINISHED }, MIGRATED_MS + LEGACY_CLOSE_GRACE_MS + 1);
      const db = metaDb({ ...MIGRATED, [LEGACY_SOURCE]: source });
      await cleanUpLegacyStorage(db, 'opfs-ahp://galiot-pg19', deps);
      expect(root.removed).toEqual([]);
      expect(deletedIdb).toEqual([]);
      expect(db.meta.has(LEGACY_DELETED_AT)).toBe(false);
      expect(logs).toEqual(['Kept the old local database: it was used again after its data was migrated.']);
    }
  });

  test('keeps an old database when it cannot tell whether it changed', async () => {
    const source = { [LEGACY_SOURCE]: 'opfs-ahp://galiot' };
    const held = new DOMException('Held by another tab', 'NoModificationAllowedError');
    for (const [meta, old] of [
      [{ ...MIGRATED, ...source }, storage({ galiot: FINISHED }, null)],
      [{ ...MIGRATED, ...source }, storage({ galiot: held })],
      [{ ...MIGRATED, ...source }, storage({ galiot: null })],
      [{ ...MIGRATED, [LEGACY_SOURCE]: 'idb://galiot' }, storage({}, null)],
      [{ [LEGACY_MIGRATED_AT]: 'not a date', ...source }, storage({ galiot: FINISHED })],
    ] as const) {
      const db = metaDb(meta);
      expect(await deleteLegacyStorage(db, old.deps)).toBe(false);
      expect(old.root.removed).toEqual([]);
      expect(old.deletedIdb).toEqual([]);
      expect(db.meta.has(LEGACY_DELETED_AT)).toBe(false);
      expect(old.logs).toEqual(['Kept the old local database: cannot tell whether it changed after its data was migrated.']);
    }
  });

  test('refuses a source that is missing or is not the old location', async () => {
    for (const source of [null, 'opfs-ahp://galiot-pg19', 'idb://galiot-pg19', 'opfs-ahp://other']) {
      const { root, deletedIdb, deps } = storage({ galiot: FINISHED, 'galiot-pg19': FINISHED });
      const db = metaDb(source === null ? MIGRATED : { ...MIGRATED, [LEGACY_SOURCE]: source });
      expect(await deleteLegacyStorage(db, deps)).toBe(false);
      expect(root.removed).toEqual([]);
      expect(deletedIdb).toEqual([]);
      expect(db.meta.has(LEGACY_DELETED_AT)).toBe(false);
    }
  });

  test('leaves alone a database that an older build creates after the deletion', async () => {
    const db = metaDb({ ...MIGRATED, [LEGACY_SOURCE]: 'opfs-ahp://galiot', [LEGACY_DELETED_AT]: '2026-12-30T00:00:00.000Z' });
    const { root, deps } = storage({ galiot: FINISHED });
    await cleanUpLegacyStorage(db, 'opfs-ahp://galiot-pg19', deps);
    expect(root.removed).toEqual([]);
  });

  test('a directory that is already gone counts as deleted', async () => {
    // Gone before the check, and gone between the check and the deletion.
    for (const entries of [{}, { galiot: FINISHED }] as Record<string, string>[]) {
      const { root, deps } = storage(entries);
      root.removeEntry = async () => { throw new DOMException('Missing', 'NotFoundError'); };
      const db = metaDb({ ...MIGRATED, [LEGACY_SOURCE]: 'opfs-ahp://galiot' });
      expect(await deleteLegacyStorage(db, deps)).toBe(true);
      expect(db.meta.has(LEGACY_DELETED_AT)).toBe(true);
    }
  });

  test('a refused deletion is logged, never thrown, and tried again on the next load', async () => {
    const { root, logs, deps } = storage({ galiot: FINISHED });
    const removeEntry = root.removeEntry;
    root.removeEntry = async () => { throw new DOMException('Held by another tab', 'NoModificationAllowedError'); };
    const db = metaDb({ ...MIGRATED, [LEGACY_SOURCE]: 'opfs-ahp://galiot' });
    await cleanUpLegacyStorage(db, 'opfs-ahp://galiot-pg19', deps);
    expect(logs).toHaveLength(1);
    expect(logs[0]).toMatch(/NoModificationAllowedError.*next load tries again/);
    expect(db.meta.has(LEGACY_DELETED_AT)).toBe(false);

    root.removeEntry = removeEntry;
    await cleanUpLegacyStorage(db, 'opfs-ahp://galiot-pg19', deps);
    expect(root.removed).toEqual(['galiot']);
    expect(db.meta.has(LEGACY_DELETED_AT)).toBe(true);
  });

  test('removes directories whose setup never finished, but not the one in use', async () => {
    // Safari after 0.6.x and a failed 0.7 candidate: nothing was migrated.
    const safari = storage({ galiot: UNFINISHED, 'galiot-pg19': UNFINISHED });
    await cleanUpLegacyStorage(metaDb({}), 'idb://galiot-pg19', safari.deps);
    expect(safari.root.removed).toEqual(['galiot', 'galiot-pg19']);
    expect(safari.deletedIdb).toEqual([]);

    const inUse = storage({ 'galiot-pg19': UNFINISHED });
    await cleanUpLegacyStorage(metaDb({}), 'opfs-ahp://galiot-pg19', inUse.deps);
    expect(inUse.root.removed).toEqual([]);
  });

  test('keeps a directory that may hold data: finished, unreadable, empty or damaged', async () => {
    const held = new DOMException('Held by another tab', 'NoModificationAllowedError');
    for (const state of [FINISHED, held, '', '{"root":', 'null', '{}', null]) {
      const { root, deps } = storage({ galiot: state });
      // "Start fresh" keeps the old data, so only the sweep could touch it.
      await cleanUpLegacyStorage(metaDb({ [LEGACY_MIGRATION_SKIPPED]: 'x' }), 'idb://galiot-pg19', deps);
      expect(root.removed).toEqual([]);
    }
  });
});
