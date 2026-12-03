import { PGlite } from '@electric-sql/pglite';
import schemaSql from './schema.sql?raw';

/**
 * The schema version this build writes.
 *
 * Bump it and add a step below whenever `schema.sql` changes. A vault lives in
 * OPFS or IndexedDB and outlives every deploy, so an existing database has to be
 * upgraded in place — a fresh `schema.sql` only ever runs for a new vault.
 */
export const SCHEMA_VERSION = 11;

// Shared by new databases and v10 upgrades. Existing cache rows have no
// resumable cursor: keep them visible until the first successful refresh.
const LISTING_PAGES_SCHEMA = `
  CREATE SEQUENCE IF NOT EXISTS listing_generation_seq;
  CREATE TABLE IF NOT EXISTS listing_pages (
    profile_id UUID NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
    bucket TEXT NOT NULL, prefix TEXT NOT NULL,
    generation BIGINT NOT NULL, profile_revision TEXT NOT NULL,
    page_count INTEGER NOT NULL CHECK (page_count BETWEEN 1 AND 20),
    cursors TEXT[] NOT NULL,
    has_more BOOLEAN NOT NULL, capped BOOLEAN NOT NULL, malformed BOOLEAN NOT NULL,
    PRIMARY KEY (profile_id, bucket, prefix)
  );`;

/** The transaction handle PGlite hands the callback. */
type Tx = Parameters<Parameters<PGlite['transaction']>[0]>[0];

async function columnExists(tx: Tx, table: string, column: string): Promise<boolean> {
  const res = await tx.query<{ exists: boolean }>(
    `SELECT EXISTS (
       SELECT FROM information_schema.columns
       WHERE table_schema = 'public' AND table_name = $1 AND column_name = $2
     )`,
    [table, column],
  );
  return res.rows[0]?.exists ?? false;
}

/**
 * v1 → v2: per-connection custom request headers.
 *
 * Guarded by a catalog lookup rather than `IF NOT EXISTS` alone, because a vault
 * can arrive here already carrying the column — a fresh database built from the
 * v2 `schema.sql` is stamped v2 directly, but one created by an intermediate
 * build is not, and the migration has to be safe to re-run either way.
 */
async function migrateToV2(tx: Tx): Promise<void> {
  if (!(await columnExists(tx, 'profiles', 'custom_headers'))) {
    await tx.exec(`ALTER TABLE profiles ADD COLUMN custom_headers JSONB`);
  }
}

/**
 * v2 → v3: per-connection network route.
 *
 * Existing rows were direct browser calls, so they stay on `user`. New inserts
 * that omit the column use `server`, which is also the fresh-schema default.
 */
async function migrateToV3(tx: Tx): Promise<void> {
  if (!(await columnExists(tx, 'profiles', 'network'))) {
    await tx.exec(
      `ALTER TABLE profiles ADD COLUMN network TEXT NOT NULL DEFAULT 'user' CHECK (network IN ('server', 'user'))`,
    );
  }
  await tx.exec(`ALTER TABLE profiles ALTER COLUMN network SET DEFAULT 'server'`);
}

/**
 * v3 → v4: one route. Every connection uses the Galiot server's network.
 *
 * Rows written by v3 as `user` were browser calls. They move to `server` so an
 * existing vault follows the same path as a new one.
 */
async function migrateToV4(tx: Tx): Promise<void> {
  if (await columnExists(tx, 'profiles', 'network')) {
    await tx.exec(`UPDATE profiles SET network = 'server' WHERE network IS DISTINCT FROM 'server'`);
  }
}

/**
 * Replace history instead of dropping its URL column in place: PostgreSQL can
 * leave dropped-column bytes in existing tuples. A v8 review build may already
 * have dropped the column, so retain its encrypted rows in the replacement.
 * This replaces the live relation, not residual data in storage or backups.
 */
async function migrateHistory(tx: Tx): Promise<void> {
  const hasUrl = await columnExists(tx, 'presigned_history', 'url');
  if (!hasUrl) {
    const dropped = await tx.query<{ exists: boolean }>(`SELECT EXISTS (
      SELECT FROM pg_attribute
      WHERE attrelid = 'public.presigned_history'::regclass AND attisdropped
    )`);
    if (!dropped.rows[0]?.exists) return;
  }

  // Match the fresh definition in schema.sql. None of the old plaintext URL
  // values are selected or passed to JS; the vault is still locked here.
  await tx.exec(`CREATE TABLE presigned_history_v9 (
    id UUID PRIMARY KEY,
    profile_id UUID NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
    target_identity TEXT,
    bucket TEXT NOT NULL,
    key TEXT NOT NULL,
    encrypted_url JSONB,
    link_type TEXT NOT NULL CHECK (link_type IN ('server', 's3', 'markdown', 'legacy')),
    permission TEXT NOT NULL CHECK (permission IN ('read', 'write')),
    expires_at TIMESTAMPTZ NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CHECK ((link_type = 'legacy') = (encrypted_url IS NULL))
  );
  INSERT INTO presigned_history_v9
    (id, profile_id, target_identity, bucket, key, encrypted_url, link_type, permission, expires_at, created_at)
    SELECT id, profile_id, target_identity, bucket, key,
      ${hasUrl ? "NULL, 'legacy'" : 'encrypted_url, link_type'}, permission, expires_at, created_at
    FROM presigned_history;
  DROP TABLE presigned_history;
  ALTER TABLE presigned_history_v9 RENAME TO presigned_history;`);
}

// Notify once per claim, not on each progress write. LISTEN and the initial
// ledger scan let peers watch tasks even if they opened before the claim.
const TRANSFER_OWNER_TRIGGER = `
  CREATE OR REPLACE FUNCTION notify_transfer_owner() RETURNS trigger AS $$
  BEGIN
    IF NEW.owner_id IS NOT NULL THEN
      PERFORM pg_notify('galiot_transfer_owner', NEW.id::text);
    END IF;
    RETURN NULL;
  END;
  $$ LANGUAGE plpgsql;
  DROP TRIGGER IF EXISTS transfer_owner_changed ON transfer_tasks;
  CREATE TRIGGER transfer_owner_changed AFTER INSERT OR UPDATE OF owner_id ON transfer_tasks
    FOR EACH ROW EXECUTE FUNCTION notify_transfer_owner();`;

/**
 * Runs database migrations to ensure the schema is up to date.
 * Uses the `_meta` table to track the current schema version.
 *
 * @param db - The PGlite database instance
 */
export async function runMigrations(db: PGlite): Promise<void> {
  await db.transaction(async (tx) => {
    // Check if _meta table exists
    const metaCheck = await tx.query<{ exists: boolean }>(`
      SELECT EXISTS (
        SELECT FROM information_schema.tables 
        WHERE table_schema = 'public' 
        AND table_name = '_meta'
      );
    `);

    const metaExists = metaCheck.rows[0]?.exists ?? false;

    if (!metaExists) {
      // First run: schema.sql is already at SCHEMA_VERSION, so stamp it as such.
      await tx.exec(schemaSql);
      await tx.exec(LISTING_PAGES_SCHEMA);
      await tx.exec(TRANSFER_OWNER_TRIGGER);
      await tx.query(`INSERT INTO _meta (key, value) VALUES ($1, $2)`, [
        'schema_version',
        String(SCHEMA_VERSION),
      ]);
      return;
    }

    const versionRes = await tx.query<{ value: string }>(
      `SELECT value FROM _meta WHERE key = 'schema_version'`,
    );
    const parsed = parseInt(versionRes.rows[0]?.value ?? '1', 10);
    // A missing or corrupt marker means "oldest shape we know", not "skip
    // everything": NaN would silently bypass every migration below.
    const current = Number.isFinite(parsed) ? parsed : 1;
    // A newer build wrote this database (rollback, or a stale tab). Stamping it
    // down would make the next upgrade skip migrations it has already run.
    if (current > SCHEMA_VERSION) {
      throw new Error(`This local database uses schema ${current}, newer than this build (${SCHEMA_VERSION}). Reload to get the current version.`);
    }

    if (current < 2) await migrateToV2(tx);
    if (current < 3) await migrateToV3(tx);
    if (current < 4) await migrateToV4(tx);

    if (current < 5) {
      await tx.exec(`ALTER TABLE transfer_tasks ADD COLUMN IF NOT EXISTS upload_fingerprint TEXT,
                   ADD COLUMN IF NOT EXISTS part_size BIGINT`);
    }

    if (current < 6) {
      await tx.exec('ALTER TABLE transfer_tasks ADD COLUMN IF NOT EXISTS target_identity TEXT');
      await tx.exec('ALTER TABLE presigned_history ADD COLUMN IF NOT EXISTS target_identity TEXT');
    }

    if (current < 7) {
      await tx.exec('ALTER TABLE profiles ADD COLUMN IF NOT EXISTS verify_editor_writes BOOLEAN NOT NULL DEFAULT FALSE');
    }

    if (current < 9) await migrateHistory(tx);

    if (current < 10) {
      await tx.exec('ALTER TABLE transfer_tasks ADD COLUMN IF NOT EXISTS owner_id UUID');
      await tx.exec(TRANSFER_OWNER_TRIGGER);
    }

    if (current < 11) await tx.exec(LISTING_PAGES_SCHEMA);

    if (current !== SCHEMA_VERSION) {
      await tx.query(`INSERT INTO _meta (key, value) VALUES ('schema_version', $1)
                      ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`, [String(SCHEMA_VERSION)]);
    }
  });
}
