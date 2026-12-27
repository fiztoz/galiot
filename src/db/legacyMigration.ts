/**
 * One-time move of local data from the PostgreSQL 18 database (PGlite 0.5,
 * location `galiot`) to the PostgreSQL 19 database (PGlite 0.6, location
 * `galiot-pg19`).
 *
 * PGlite 0.6 cannot open a data directory written by 0.5, so the old database
 * is opened with the pinned 0.5.17 engine (`pglite-legacy`, dynamic import
 * only) and its rows are copied into the new one inside one verified
 * transaction. Galiot's own code never writes to the old location. The migrated
 * copy is deleted on a later load (`DELETE_LEGACY_STORAGE`), unless something
 * has written to it since.
 *
 * Keep this module free of browser globals and of any static import of
 * `pglite-legacy`; the main thread imports the error type from here.
 */
import type { PGlite } from '@electric-sql/pglite';
import { runMigrations, SCHEMA_VERSION } from './migrations';
import {
  dataDirFor, existingDatabase, idbDatabaseName, opfsHasCompletedDatabase, opfsHasUnfinishedDatabase,
  opfsLastWrite, type OpfsDirectoryLike, type StorageEnv,
} from './storage';

/** Where PGlite 0.5 builds kept the database (OPFS or IndexedDB). Only ever read. */
export const LEGACY_DATABASE_NAME = 'galiot';
/** Where the PGlite 0.6 (PostgreSQL 19) database lives. */
export const DATABASE_NAME = 'galiot-pg19';

/**
 * Enabled (issue #85): the worker runs `cleanUpLegacyStorage` on every load
 * that does not migrate or skip the migration. It deletes the migrated old
 * database once, if it is unchanged since, and OPFS directories whose setup
 * never finished.
 *
 * The deletion is permanent, so someone who goes back to a build before 0.7
 * finds no connections there.
 */
export const DELETE_LEGACY_STORAGE = true;

/** `_meta` keys written by this migration. */
export const LEGACY_MIGRATED_AT = 'legacy_migrated_at';
export const LEGACY_SOURCE = 'legacy_source';
export const LEGACY_MIGRATION_SKIPPED = 'legacy_migration_skipped';
/** `_meta` key written once the old database has been deleted. */
export const LEGACY_DELETED_AT = 'legacy_deleted_at';

/**
 * Copied in this order so every foreign key finds its parent. The caches
 * (`listing_pages`, `objects_cache`) are left behind and refill from S3.
 */
export const COPIED_TABLES = ['_meta', 'profiles', 'transfer_tasks', 'transfer_parts', 'presigned_history'] as const;

/**
 * How long after `legacy_migrated_at` the old database may still be written by
 * the migration itself: the copy commits, then the old engine shuts down. A
 * slower shutdown only means that the old database is kept.
 */
export const LEGACY_CLOSE_GRACE_MS = 60_000;

/** Vault key material that must arrive byte-identical. */
export const VAULT_KEYS = ['salt', 'wrapped_dek', 'vault_generation', 'vault_passkey'] as const;

/**
 * How long a migration attempt (opening the old database and copying it) may go
 * without any sign of progress before it counts as stalled. It does not limit
 * the total time of an attempt that keeps advancing.
 */
export const LEGACY_MIGRATION_TIMEOUT_MS = 60_000;
const LEGACY_MIGRATION_TIMEOUT_REASON = 'The upgrade did not finish in time. Close your other Galiot tabs, then retry.';

/** BroadcastChannel the worker uses to tell every tab about the upgrade. */
export const DB_UPGRADE_CHANNEL = 'galiot-db-upgrade';

/**
 * What the worker posts on `DB_UPGRADE_CHANNEL`: progress, a failure, and
 * `reload` once "Start fresh" has been recorded or a tab asked to retry.
 */
export type UpgradeEvent =
  | { phase: 'migrating' }
  | { phase: 'done' }
  | { phase: 'failed'; reason: string; detail: string }
  | { phase: 'reload' };

/**
 * What a tab posts on `DB_UPGRADE_CHANNEL`: `status` asks the worker to repeat
 * its last event (for a tab that opened later), `skip` is "Start fresh" and
 * `retry` has every tab reload so a fresh worker tries again. Any tab may send
 * either; only the worker, which runs in the leader tab, acts on them.
 */
export type UpgradeRequest = { request: 'status' } | { request: 'skip' } | { request: 'retry' };

export function isUpgradeEvent(value: unknown): value is UpgradeEvent {
  if (typeof value !== 'object' || value === null) return false;
  const event = value as Record<string, unknown>;
  switch (event.phase) {
    case 'migrating':
    case 'done':
    case 'reload':
      return true;
    case 'failed':
      return typeof event.reason === 'string' && typeof event.detail === 'string';
    default:
      return false;
  }
}

export function isUpgradeRequest(value: unknown): value is UpgradeRequest {
  if (typeof value !== 'object' || value === null) return false;
  const request = (value as Record<string, unknown>).request;
  return request === 'status' || request === 'skip' || request === 'retry';
}

/**
 * The migration did not complete. Nothing was committed to the new database
 * and the old one is intact. `reason` is for people; `detail` is the
 * underlying error (`Name: message`), used to recognise storage conflicts.
 */
export class LegacyMigrationError extends Error {
  constructor(readonly reason: string, readonly detail: string = '', options?: { cause?: unknown }) {
    super(detail ? `${reason} (${detail})` : reason, options);
    this.name = 'LegacyMigrationError';
  }
}

interface Rows<T> {
  rows: T[];
}

/** What the migration needs from a transaction, on either engine. */
export interface MigrationTx {
  query<T>(sql: string, params?: unknown[]): Promise<Rows<T>>;
  exec(sql: string): Promise<unknown>;
}

/** What the migration needs from a database, on either engine. */
export interface MigrationDb extends MigrationTx {
  transaction<T>(callback: (tx: MigrationTx) => Promise<T>): Promise<T>;
}

/** The old database, opened with the 0.5 engine. */
export interface LegacyDb extends MigrationDb {
  close(): Promise<void>;
}

function describeError(err: unknown): string {
  return err instanceof Error ? `${err.name}: ${err.message}` : String(err);
}

/**
 * Opens the old database with PGlite 0.5.17. The engine loads through a
 * dynamic import so it stays out of the main and worker entry chunks.
 */
export async function openLegacyDatabase(dataDir: string): Promise<LegacyDb> {
  const [{ PGlite: LegacyPGlite }, { pg_trgm }] = await Promise.all([
    import('pglite-legacy'),
    import('pglite-legacy/contrib/pg_trgm'),
  ]);
  // pg_trgm backs a GIN index in objects_cache, so the engine must know it.
  return LegacyPGlite.create(dataDir, { extensions: { pg_trgm } });
}

/**
 * The old database's `dataDir`, or null when there is none. Looks at storage
 * entries only (see `existingDatabase`). An OPFS directory whose initdb never
 * finished is not an old database: it holds no data. When both backends hold
 * one, OPFS is used, which is what the old build picked wherever OPFS existed,
 * unless its directory shows no finished database. A state file that cannot be
 * read right now counts as finished, so a held directory still reaches the
 * conflict path instead of being skipped.
 */
export async function findLegacyDatabase(env: StorageEnv<unknown>): Promise<string | null> {
  const existing = await existingDatabase(LEGACY_DATABASE_NAME, env);
  if (existing === null) return null;
  if (existing === 'both') {
    const root = await env.getOpfsRoot();
    const completed = root ? await opfsHasCompletedDatabase(root, LEGACY_DATABASE_NAME) : null;
    const backend = completed === false ? 'idb' : 'opfs';
    env.log?.(`Both OPFS and IndexedDB hold an old database; migrating from ${backend === 'opfs' ? 'OPFS' : 'IndexedDB'}.`);
    return dataDirFor(backend, LEGACY_DATABASE_NAME);
  }
  if (existing === 'opfs') {
    // v0.6.3 used OPFS-AHP in Safari too, where its handle pool cannot open, so
    // initdb never ran. Opening that directory again would fail the same way.
    const root = await env.getOpfsRoot();
    if (root && (await opfsHasCompletedDatabase(root, LEGACY_DATABASE_NAME)) === false) {
      env.log?.('The old OPFS database never finished its setup; nothing to migrate.');
      return null;
    }
  }
  return dataDirFor(existing, LEGACY_DATABASE_NAME);
}

/**
 * Whether the old database should be copied: it exists, the new database has
 * not been migrated or told to skip, and no vault (so no user data) was
 * created in the new database.
 */
export async function needsMigration(newDb: Pick<MigrationDb, 'query'>, legacyDataDir: string | null): Promise<boolean> {
  if (!legacyDataDir) return false;
  const { rows } = await newDb.query<{ key: string }>(
    'SELECT key FROM _meta WHERE key IN ($1, $2, $3)',
    [LEGACY_MIGRATED_AT, LEGACY_MIGRATION_SKIPPED, 'salt'],
  );
  return rows.length === 0;
}

/** Records "Start fresh": later loads never try to migrate. The old data stays on disk. */
export async function skipLegacyMigration(newDb: Pick<MigrationDb, 'query'>): Promise<void> {
  await newDb.query(
    'INSERT INTO _meta (key, value) VALUES ($1, $2) ON CONFLICT (key) DO NOTHING',
    [LEGACY_MIGRATION_SKIPPED, new Date().toISOString()],
  );
}

interface ColumnInfo {
  column_name: string;
  column_type: string;
}

/** Columns of a table in table order, with their exact type, from information_schema. */
async function tableColumns(tx: MigrationTx, table: string): Promise<ColumnInfo[]> {
  const { rows } = await tx.query<ColumnInfo>(
    `SELECT c.column_name::text AS column_name, format_type(a.atttypid, a.atttypmod) AS column_type
       FROM information_schema.columns c
       JOIN pg_attribute a
         ON a.attrelid = format('%I.%I', c.table_schema, c.table_name)::regclass
        AND a.attname = c.column_name
      WHERE c.table_schema = 'public' AND c.table_name = $1
      ORDER BY c.ordinal_position`,
    [table],
  );
  return rows;
}

/** Sequences that columns of `table` own or draw defaults from. */
async function tableSequences(tx: MigrationTx, table: string): Promise<string[]> {
  const { rows } = await tx.query<{ sequence: string }>(
    `SELECT DISTINCT s.oid::regclass::text AS sequence
       FROM pg_class s
       JOIN pg_depend d ON d.objid = s.oid AND d.classid = 'pg_class'::regclass
      WHERE s.relkind = 'S'
        AND d.refobjid = format('public.%I', $1::text)::regclass
        AND d.deptype IN ('a', 'i')
     UNION
     SELECT DISTINCT d.refobjid::regclass::text AS sequence
       FROM pg_attrdef ad
       JOIN pg_depend d ON d.objid = ad.oid AND d.classid = 'pg_attrdef'::regclass
       JOIN pg_class s ON s.oid = d.refobjid AND s.relkind = 'S'
      WHERE ad.adrelid = format('public.%I', $1::text)::regclass
      ORDER BY 1`,
    [table],
  );
  return rows.map((row) => row.sequence);
}

function quoteIdent(name: string): string {
  return `"${name.replace(/"/g, '""')}"`;
}

/**
 * Fixed text formats on both sides, so every value leaves PostgreSQL 18 and
 * enters PostgreSQL 19 as the same text. SET LOCAL ends with the transaction.
 */
const TEXT_FORMAT_SETTINGS = `
  SET LOCAL DateStyle = 'ISO, YMD';
  SET LOCAL TimeZone = 'UTC';
  SET LOCAL IntervalStyle = 'iso_8601';
  SET LOCAL extra_float_digits = 3;
  SET LOCAL bytea_output = 'hex';`;

const INSERT_BATCH_ROWS = 200;

type TextRow = Record<string, string | null>;

interface LegacySnapshot {
  columns: Map<string, ColumnInfo[]>;
  rows: Map<string, TextRow[]>;
  sequences: Map<string, { name: string; last_value: string; is_called: boolean }[]>;
}

async function readLegacy(legacy: LegacyDb): Promise<LegacySnapshot> {
  return legacy.transaction(async (tx) => {
    await tx.exec(TEXT_FORMAT_SETTINGS);
    const snapshot: LegacySnapshot = { columns: new Map(), rows: new Map(), sequences: new Map() };
    for (const table of COPIED_TABLES) {
      const columns = await tableColumns(tx, table);
      if (columns.length === 0) throw new LegacyMigrationError(`The old database has no ${table} table.`);
      snapshot.columns.set(table, columns);
      const select = columns.map((c) => `${quoteIdent(c.column_name)}::text AS ${quoteIdent(c.column_name)}`).join(', ');
      snapshot.rows.set(table, (await tx.query<TextRow>(`SELECT ${select} FROM ${quoteIdent(table)}`)).rows);
      const sequences = [];
      for (const name of await tableSequences(tx, table)) {
        const { rows } = await tx.query<{ last_value: string; is_called: boolean }>(
          `SELECT last_value::text AS last_value, is_called FROM ${name}`,
        );
        if (rows[0]) sequences.push({ name, ...rows[0] });
      }
      snapshot.sequences.set(table, sequences);
    }
    return snapshot;
  });
}

function rowKey(row: TextRow, columns: string[]): string {
  return JSON.stringify(columns.map((column) => row[column] ?? null));
}

function sameRows(a: TextRow[], b: TextRow[], columns: string[]): boolean {
  if (a.length !== b.length) return false;
  const left = a.map((row) => rowKey(row, columns)).sort();
  const right = b.map((row) => rowKey(row, columns)).sort();
  return left.every((key, i) => key === right[i]);
}

async function copyInto(
  tx: MigrationTx,
  snapshot: LegacySnapshot,
  legacyDataDir: string,
  progress: () => void = () => {},
): Promise<void> {
  await tx.exec(TEXT_FORMAT_SETTINGS);
  progress();

  // The new database must not hold anything yet beyond its schema version.
  const meta = await tx.query<{ key: string }>('SELECT key FROM _meta');
  if (meta.rows.some((row) => row.key !== 'schema_version')) {
    throw new LegacyMigrationError('The new database already holds settings.');
  }
  for (const table of COPIED_TABLES) {
    if (table === '_meta') continue;
    const { rows } = await tx.query<{ n: number }>(`SELECT count(*)::int AS n FROM ${quoteIdent(table)}`);
    if ((rows[0]?.n ?? 0) > 0) throw new LegacyMigrationError(`The new database already holds ${table} rows.`);
  }

  const copiedColumns = new Map<string, string[]>();
  for (const table of COPIED_TABLES) {
    const newColumns = await tableColumns(tx, table);
    const newTypes = new Map(newColumns.map((c) => [c.column_name, c.column_type]));
    const legacyColumns = snapshot.columns.get(table) ?? [];
    const shared = legacyColumns.filter((c) => newTypes.has(c.column_name));
    // A column whose type differs would need a conversion, not a copy.
    const changed = shared.filter((c) => newTypes.get(c.column_name) !== c.column_type);
    if (changed.length > 0) {
      throw new LegacyMigrationError(
        `Column types changed in ${table}: ${changed.map((c) => `${c.column_name} ${c.column_type} -> ${newTypes.get(c.column_name)}`).join(', ')}.`,
      );
    }
    const names = shared.map((c) => c.column_name);
    copiedColumns.set(table, names);
    const casts = shared.map((c) => c.column_type);
    const rows = snapshot.rows.get(table) ?? [];
    const conflict = table === '_meta' ? ' ON CONFLICT (key) DO NOTHING' : '';
    for (let start = 0; start < rows.length; start += INSERT_BATCH_ROWS) {
      const batch = rows.slice(start, start + INSERT_BATCH_ROWS);
      const params: (string | null)[] = [];
      const tuples = batch.map((row) => {
        const slots = names.map((name, i) => {
          params.push(row[name] ?? null);
          return `$${params.length}::${casts[i]}`;
        });
        return `(${slots.join(', ')})`;
      });
      await tx.query(
        `INSERT INTO ${quoteIdent(table)} (${names.map(quoteIdent).join(', ')}) VALUES ${tuples.join(', ')}${conflict}`,
        params,
      );
      progress();
    }
    for (const sequence of snapshot.sequences.get(table) ?? []) {
      await tx.query(`SELECT setval($1::regclass, $2::bigint, $3::boolean)`, [sequence.name, sequence.last_value, sequence.is_called]);
    }
    progress();
  }

  await tx.query(
    `INSERT INTO _meta (key, value) VALUES ('schema_version', $1) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`,
    [String(SCHEMA_VERSION)],
  );

  // Verify before committing: equal row counts, equal rows, identical vault keys.
  for (const table of COPIED_TABLES) {
    const names = copiedColumns.get(table) ?? [];
    const select = names.map((name) => `${quoteIdent(name)}::text AS ${quoteIdent(name)}`).join(', ');
    const copied = (await tx.query<TextRow>(`SELECT ${select} FROM ${quoteIdent(table)}`)).rows;
    let expected = snapshot.rows.get(table) ?? [];
    if (table === '_meta') {
      expected = [
        ...expected.filter((row) => row.key !== 'schema_version'),
        { key: 'schema_version', value: String(SCHEMA_VERSION) },
      ];
    }
    if (copied.length !== expected.length) {
      throw new LegacyMigrationError(`Row count check failed for ${table}: ${expected.length} in the old database, ${copied.length} copied.`);
    }
    if (!sameRows(copied, expected, names)) {
      throw new LegacyMigrationError(`The copied ${table} rows differ from the old database.`);
    }
    progress();
  }
  const legacyMeta = new Map((snapshot.rows.get('_meta') ?? []).map((row) => [row.key, row.value]));
  const { rows: newMetaRows } = await tx.query<{ key: string; value: string }>(
    'SELECT key, value FROM _meta WHERE key IN ($1, $2, $3, $4)',
    [...VAULT_KEYS],
  );
  const newMeta = new Map(newMetaRows.map((row) => [row.key, row.value]));
  for (const key of VAULT_KEYS) {
    if ((legacyMeta.get(key) ?? null) !== (newMeta.get(key) ?? null)) {
      throw new LegacyMigrationError(`The vault key ${key} did not copy exactly.`);
    }
  }

  await tx.query(
    'INSERT INTO _meta (key, value) VALUES ($1, $2), ($3, $4)',
    [LEGACY_MIGRATED_AT, new Date().toISOString(), LEGACY_SOURCE, legacyDataDir],
  );
}

export interface MigrateLegacyOptions {
  /** The old database's dataDir, for example `opfs-ahp://galiot`. */
  legacyDataDir: string;
  /** Opens the old database; `openLegacyDatabase` in the worker. */
  openLegacy: (dataDir: string) => Promise<LegacyDb>;
  /** The new database, already at `SCHEMA_VERSION`. */
  newDb: MigrationDb;
  report?: (event: UpgradeEvent) => void;
  /**
   * True once the caller has given up on this attempt (it timed out). The
   * migration then stops at its next step and, before the copy commits, throws
   * so that the copy rolls back: an abandoned attempt must not change anything
   * after the caller reported a failure.
   */
  cancelled?: () => boolean;
  /**
   * Called at every step boundary and after every INSERT batch of the copy, so
   * the caller can tell a long migration that advances from one that stalled.
   * A step that cannot report from inside (a single query) is one call apart.
   */
  progress?: () => void;
}

/**
 * Copies every row of `_meta`, `profiles`, `transfer_tasks`, `transfer_parts`
 * and `presigned_history` from the old database into the new one, in one
 * transaction that is verified before it commits. Any failure rolls back and
 * throws `LegacyMigrationError`; the old database is closed either way.
 */
export async function migrateLegacy({ legacyDataDir, openLegacy, newDb, report, cancelled, progress }: MigrateLegacyOptions): Promise<void> {
  report?.({ phase: 'migrating' });
  progress?.();
  let legacy: LegacyDb | null = null;
  // A step boundary: stops an abandoned attempt, and tells the caller it is alive.
  const ensureActive = () => {
    if (cancelled?.()) throw new LegacyMigrationError('The upgrade was abandoned.', 'cancelled');
    progress?.();
  };
  try {
    try {
      legacy = await openLegacy(legacyDataDir);
    } catch (err) {
      throw new LegacyMigrationError('The old local database could not be opened.', describeError(err), { cause: err });
    }
    ensureActive();
    try {
      // runMigrations is typed for the current engine; the 0.5 engine has the
      // same transaction/query/exec surface it uses.
      await runMigrations(legacy as unknown as PGlite);
    } catch (err) {
      throw new LegacyMigrationError(`The old local database could not be brought to schema ${SCHEMA_VERSION}.`, describeError(err), { cause: err });
    }
    ensureActive();
    let snapshot: LegacySnapshot;
    try {
      snapshot = await readLegacy(legacy);
    } catch (err) {
      if (err instanceof LegacyMigrationError) throw err;
      throw new LegacyMigrationError('The old local database could not be read.', describeError(err), { cause: err });
    }
    ensureActive();
    try {
      await newDb.transaction(async (tx) => {
        // Each batch is a step boundary too, so an abandoned copy stops early.
        await copyInto(tx, snapshot, legacyDataDir, ensureActive);
        // Throwing here, still inside the transaction, rolls the copy back.
        ensureActive();
      });
    } catch (err) {
      if (err instanceof LegacyMigrationError) throw err;
      throw new LegacyMigrationError('Copying into the new local database failed.', describeError(err), { cause: err });
    }
  } catch (err) {
    const failure = err instanceof LegacyMigrationError
      ? err
      : new LegacyMigrationError('The local database upgrade failed.', describeError(err), { cause: err });
    report?.({ phase: 'failed', reason: failure.reason, detail: failure.detail });
    throw failure;
  } finally {
    if (legacy) {
      try {
        await legacy.close();
      } catch {
        // The copy is committed or rolled back already; a failed close only
        // means the handles go away with the worker.
      }
    }
  }
  report?.({ phase: 'done' });
}

/**
 * The worker's upgrade step: migrates when `needsMigration` says so, and does
 * nothing otherwise. Returns whether it migrated.
 */
export async function upgradeFromLegacy(options: Omit<MigrateLegacyOptions, 'legacyDataDir'> & { legacyDataDir: string | null }): Promise<boolean> {
  const { legacyDataDir } = options;
  if (!legacyDataDir || !(await needsMigration(options.newDb, legacyDataDir))) return false;
  await migrateLegacy({ ...options, legacyDataDir });
  return true;
}

/** The worker's end of `DB_UPGRADE_CHANNEL`. */
export interface UpgradeChannel {
  post(event: UpgradeEvent): void;
  /** Calls back for each request from a tab. Returns an unsubscribe function. */
  onRequest(listener: (request: UpgradeRequest) => void): () => void;
}

/**
 * The worker's upgrade step with progress on `channel`.
 *
 * Migrates when needed. If the migration fails, the failure is posted and
 * this stays pending, so no tab is served, until a tab asks for one of two
 * things. `skip` ("Start fresh") records `legacy_migration_skipped`, posts
 * `reload` and resolves. `retry` posts `reload` so every tab reloads, and this
 * worker keeps waiting (its tab is reloading). The next attempt runs in a
 * fresh worker, because one whose open of the old database failed cannot be
 * trusted to run the migration again.
 *
 * This worker runs in whichever tab won the leader election, and no user can
 * tell which. A tab that is not the leader therefore sends `retry` instead of
 * reloading: its own reload would only reach the same stuck leader.
 *
 * After posting `reload` for a retry the worker calls `closeWorker`, so its
 * storage handles are gone before the reloaded tabs elect a new worker. A new
 * worker that opened the old database while the failed one still held handles
 * stalled instead of failing. `skip` does not close the worker.
 *
 * The timeout is for a stall, not for a long migration. An attempt that shows
 * no progress for `timeoutMs` (progress is reported at each step and after each
 * INSERT batch of the copy; the timer restarts on each signal) is reported as a
 * failure (detail `timeout`) and handled like any other: a stalled open must
 * not leave every tab on the upgrade screen. A large old database that keeps
 * advancing never times out, however long it takes. The abandoned attempt is cancelled: its
 * events are dropped and it stops at its next step or, if it already copied,
 * rolls the copy back before commit (the copy is one transaction). The one
 * window left is an attempt that passed that last check just as the timeout
 * fired; its copy then commits. That is safe: `legacy_migrated_at` is written
 * with the data, so the next worker finds nothing to migrate, and a skip
 * written meanwhile only adds a marker that stops a migration of data that is
 * already there.
 *
 * Both requests count only while the last posted event is a failure that no
 * request has answered yet. At any other time they are ignored.
 */
export async function runLegacyUpgrade(
  options: Omit<MigrateLegacyOptions, 'legacyDataDir' | 'report' | 'cancelled' | 'progress'> & {
    legacyDataDir: string | null;
    channel: UpgradeChannel;
    /** Ends this worker after a retry; the database worker passes `() => self.close()`. */
    closeWorker?: () => void;
    /** How long an attempt may go without progress; `LEGACY_MIGRATION_TIMEOUT_MS` by default. */
    timeoutMs?: number;
  },
): Promise<'not-needed' | 'migrated' | 'skipped'> {
  const { channel, closeWorker, timeoutMs = LEGACY_MIGRATION_TIMEOUT_MS, ...rest } = options;
  type Action = 'skip' | 'retry';
  let last: UpgradeEvent | null = null;
  // Whether the posted failure was answered already by a skip or a retry.
  let answered = false;
  let queued: Action | null = null;
  let wake: ((action: Action) => void) | null = null;
  const post = (event: UpgradeEvent) => {
    last = event;
    if (event.phase === 'failed') answered = false;
    channel.post(event);
  };
  // The failure is posted before the migration call returns, so a request can
  // arrive before this worker waits for one; it is kept until then.
  const nextAction = () => new Promise<Action>((resolve) => {
    if (queued) {
      const action = queued;
      queued = null;
      resolve(action);
    } else {
      wake = resolve;
    }
  });
  const stop = channel.onRequest((request) => {
    if (request.request === 'status') {
      if (last) channel.post(last);
      return;
    }
    if (last?.phase !== 'failed' || answered) return;
    answered = true;
    if (wake) {
      const resolve = wake;
      wake = null;
      resolve(request.request);
    } else {
      queued = request.request;
    }
  });
  // Set when the attempt stalled. From then on its events are dropped and
  // `migrateLegacy` stops at its next step or rolls its copy back.
  let abandoned = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    try {
      let timedOut: () => void = () => {};
      const deadline = new Promise<{ timedOut: true }>((resolve) => {
        timedOut = () => resolve({ timedOut: true });
      });
      // The deadline counts from the last sign of progress, not from the start.
      const armDeadline = () => {
        clearTimeout(timer);
        timer = setTimeout(timedOut, timeoutMs);
      };
      armDeadline();
      const attempt = upgradeFromLegacy({
        ...rest,
        report: (event) => { if (!abandoned) post(event); },
        cancelled: () => abandoned,
        progress: () => { if (!abandoned) armDeadline(); },
      }).then((migrated) => ({ migrated }), (error: unknown) => ({ error }));
      // The attempt's rejection is handled above, so one that arrives after the
      // timeout is not reported as unhandled.
      const result = await Promise.race([attempt, deadline]);
      if ('migrated' in result) return result.migrated ? 'migrated' : 'not-needed';
      if ('error' in result) {
        if (!(result.error instanceof LegacyMigrationError)) throw result.error;
      } else {
        abandoned = true;
        post({ phase: 'failed', reason: LEGACY_MIGRATION_TIMEOUT_REASON, detail: 'timeout' });
      }
    } finally {
      clearTimeout(timer);
    }
    for (;;) {
      if ((await nextAction()) === 'skip') {
        await skipLegacyMigration(rest.newDb);
        post({ phase: 'reload' });
        return 'skipped';
      }
      // A retry reloads every tab, this worker's tab included. The migration
      // is not run again here: a worker whose open of the old database failed
      // is not reusable (the engine may hold storage handles or be half
      // initialised), so a fresh worker must make the next attempt. Closing
      // the worker releases its storage handles before any new worker can
      // open the old database. If it keeps running (no `closeWorker`, as in
      // tests), it waits and never serves an unmigrated database. With
      // `reload` posted, further requests are ignored.
      post({ phase: 'reload' });
      closeWorker?.();
    }
  } finally {
    stop();
  }
}

export interface LegacyStorageDeps {
  getOpfsRoot(): Promise<OpfsDirectoryLike | null>;
  /** See `idbLastWrite`. */
  idbLastWrite(name: string): Promise<number | 'missing' | null>;
  deleteIdbDatabase(name: string): Promise<void>;
  log?(message: string): void;
}

/**
 * Deletes the old database that was copied into `newDb`, once. Returns whether
 * it deleted anything.
 *
 * Only the location recorded as `legacy_source` is touched. When OPFS and
 * IndexedDB both held an old database, only one of them was copied, and the
 * other may hold the only copy of its data. Without `legacy_migrated_at` (the
 * user chose "Start fresh", or nothing was migrated) nothing is deleted.
 *
 * An old database written after its migration is kept. Someone went back to a
 * build before 0.7, or used an old tab, and that work exists nowhere else: the
 * migration never runs twice. The check uses the files' own times, so it also
 * holds for data that 0.7 to 0.10 migrated. When the time is unknown, it is
 * kept too.
 *
 * `legacy_deleted_at` is written after the deletion, so a later load never
 * deletes a database that an older build has created there since. Rejects when
 * the browser refuses, for example while an old tab still holds the files.
 */
export async function deleteLegacyStorage(newDb: Pick<MigrationDb, 'query'>, deps: LegacyStorageDeps): Promise<boolean> {
  const { rows } = await newDb.query<{ key: string; value: string }>(
    'SELECT key, value FROM _meta WHERE key IN ($1, $2, $3)',
    [LEGACY_MIGRATED_AT, LEGACY_SOURCE, LEGACY_DELETED_AT],
  );
  const meta = new Map(rows.map((row) => [row.key, row.value]));
  if (!meta.has(LEGACY_MIGRATED_AT) || meta.has(LEGACY_DELETED_AT)) return false;

  const source = meta.get(LEGACY_SOURCE);
  const migratedAt = Date.parse(meta.get(LEGACY_MIGRATED_AT) ?? '');
  // `missing` is gone already: the browser cleared it, or an earlier load was
  // cut off between the deletion and the record below.
  const unchanged = (lastWrite: number | 'missing' | null) => {
    if (lastWrite === 'missing') return true;
    if (lastWrite !== null && lastWrite <= migratedAt + LEGACY_CLOSE_GRACE_MS) return true;
    deps.log?.(lastWrite === null || Number.isNaN(migratedAt)
      ? 'Kept the old local database: cannot tell whether it changed after its data was migrated.'
      : 'Kept the old local database: it was used again after its data was migrated.');
    return false;
  };
  if (source === dataDirFor('opfs', LEGACY_DATABASE_NAME)) {
    const root = await deps.getOpfsRoot();
    if (!root || !unchanged(await opfsLastWrite(root, LEGACY_DATABASE_NAME))) return false;
    try {
      await root.removeEntry(LEGACY_DATABASE_NAME, { recursive: true });
    } catch (err) {
      if (!(err instanceof Error && err.name === 'NotFoundError')) throw err;
    }
  } else if (source === dataDirFor('idb', LEGACY_DATABASE_NAME)) {
    const name = idbDatabaseName(LEGACY_DATABASE_NAME);
    if (!unchanged(await deps.idbLastWrite(name))) return false;
    await deps.deleteIdbDatabase(name);
  } else {
    return false;
  }
  await newDb.query(
    'INSERT INTO _meta (key, value) VALUES ($1, $2) ON CONFLICT (key) DO NOTHING',
    [LEGACY_DELETED_AT, new Date().toISOString()],
  );
  return true;
}

/**
 * Frees the storage that the PostgreSQL 19 upgrade left behind: the migrated
 * old database (see `deleteLegacyStorage`), and OPFS directories named `galiot`
 * or `galiot-pg19` whose setup never finished (0.6.x builds left those in
 * Safari). Such a directory holds no database. The one in use,
 * `currentDataDir`, is never considered.
 *
 * Never rejects. Freeing storage must not stop Galiot from starting, so a
 * refusal is logged and the next load tries again.
 */
export async function cleanUpLegacyStorage(
  newDb: Pick<MigrationDb, 'query'>,
  currentDataDir: string,
  deps: LegacyStorageDeps,
): Promise<void> {
  try {
    if (await deleteLegacyStorage(newDb, deps)) deps.log?.('Deleted the old local database; its data was migrated earlier.');
  } catch (err) {
    deps.log?.(`Could not delete the old local database (${describeError(err)}); the next load tries again.`);
  }
  for (const name of [LEGACY_DATABASE_NAME, DATABASE_NAME]) {
    if (dataDirFor('opfs', name) === currentDataDir) continue;
    try {
      const root = await deps.getOpfsRoot();
      if (!root || !(await opfsHasUnfinishedDatabase(root, name))) continue;
      await root.removeEntry(name, { recursive: true });
      deps.log?.(`Removed the OPFS directory "${name}", whose setup never finished.`);
    } catch (err) {
      deps.log?.(`Could not remove the unfinished OPFS directory "${name}" (${describeError(err)}); the next load tries again.`);
    }
  }
}
