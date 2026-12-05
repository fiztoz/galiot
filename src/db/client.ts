import { PGliteWorker } from '@electric-sql/pglite/worker';
import { live } from '@electric-sql/pglite/live';
import type { PGliteWithLive } from '@electric-sql/pglite/live';
import { SCHEMA_VERSION } from './migrations';

/** The application database: a PGlite worker client with the live extension. */
export type AppDB = PGliteWorker & PGliteWithLive;

/**
 * Election id shared by every Galiot tab. PGlite's default folds the bundled
 * worker's URL in, and that file name is content-hashed, so two builds would
 * otherwise elect separate leaders over the same storage.
 */
export const DB_ELECTION_ID = 'galiot-db';

/**
 * The tabs of two different builds now share one database leader, and its
 * schema does not match this build. Continuing could read or write the wrong
 * shape, so the app stops and asks for a reload.
 */
export class BuildMismatchError extends Error {
  constructor(readonly stored: string | null, readonly expected: number = SCHEMA_VERSION) {
    super(
      stored === null
        ? `The local database has no schema version; this build expects ${expected}.`
        : `The local database uses schema ${stored}; this build expects ${expected}.`,
    );
    this.name = 'BuildMismatchError';
  }
}

/** Whether the stored `_meta.schema_version` value is the one this build runs. */
export function schemaVersionMatches(stored: string | null | undefined, expected: number = SCHEMA_VERSION): boolean {
  if (stored === null || stored === undefined || !/^\d+$/.test(stored.trim())) return false;
  return Number(stored) === expected;
}

/** Throws `BuildMismatchError` unless the shared database matches this build. */
export async function assertSchemaVersion(db: Pick<AppDB, 'query'>): Promise<void> {
  const { rows } = await db.query<{ value: string }>(`SELECT value FROM _meta WHERE key = 'schema_version'`);
  const stored = rows[0]?.value ?? null;
  if (!schemaVersionMatches(stored)) throw new BuildMismatchError(stored);
}

/**
 * Whether a failure means another tab (usually of another build) holds the
 * exclusive OPFS access handles, which is not a private-browsing problem.
 */
export function isStorageConflictError(err: unknown): boolean {
  const name = err instanceof Error ? err.name : '';
  const message = err instanceof Error ? err.message : String(err);
  return name === 'NoModificationAllowedError' ||
    /NoModificationAllowedError|access ?handle/i.test(message);
}

const mismatchListeners = new Set<(error: BuildMismatchError) => void>();

/**
 * Calls back when a later leader election hands this tab a database whose
 * schema no longer matches this build. Returns an unsubscribe function.
 */
export function onBuildMismatch(listener: (error: BuildMismatchError) => void): () => void {
  mismatchListeners.add(listener);
  return () => { mismatchListeners.delete(listener); };
}

function watchLeaderSchema(db: AppDB): void {
  db.onLeaderChange(() => {
    void (async () => {
      try {
        // `waitReady` settles once the new leader has finished its migrations.
        await db.waitReady;
        await assertSchemaVersion(db);
      } catch (err) {
        if (err instanceof BuildMismatchError) for (const listener of mismatchListeners) listener(err);
        // Anything else is a transient leader hand-over; queries retry on their own.
      }
    })();
  });
}

let dbPromise: Promise<AppDB> | null = null;

/**
 * Spawns the PGlite worker and connects this tab to the shared instance.
 * OPFS-AHP / IndexedDB selection and schema migrations happen worker-side.
 * Safe to call multiple times — resolves to the same connection.
 */
export function initDb(): Promise<AppDB> {
  if (dbPromise) return dbPromise;

  dbPromise = (async () => {
    const worker = new Worker(new URL('../workers/pglite.worker.ts', import.meta.url), {
      type: 'module',
    });

    // A worker-side migration failure can leave `waitReady` pending forever,
    // which hung the vault gate with no error. Race readiness against worker
    // errors and a deadline so init rejects readably and stays retryable.
    let fail: (err: Error) => void = () => {};
    const failure = new Promise<never>((_, reject) => {
      fail = reject;
    });
    const timer = setTimeout(
      () => fail(new Error('The database worker did not become ready within 30 seconds.')),
      30_000,
    );
    worker.addEventListener('error', (event) =>
      fail(new Error(`The database worker failed to start: ${event.message}`)),
    );
    worker.addEventListener('messageerror', () =>
      fail(new Error('The database worker sent an unreadable message.')),
    );

    try {
      const db = (await Promise.race([
        PGliteWorker.create(worker, { id: DB_ELECTION_ID, extensions: { live } }),
        failure,
      ])) as AppDB;

      // Block until the leader has finished migrations before first use.
      await Promise.race([db.waitReady, failure]);
      // One leader now serves every build. `waitReady` resolves after that
      // leader's migrations, so its stored version says which build it runs.
      await Promise.race([assertSchemaVersion(db), failure]);
      watchLeaderSchema(db);
      return db;
    } catch (err) {
      worker.terminate();
      throw err;
    } finally {
      clearTimeout(timer);
    }
  })();

  dbPromise.catch(() => {
    // Allow a retry after a failed init.
    dbPromise = null;
  });

  return dbPromise;
}

/** Columns every `ConnectionRow` query selects, so no caller drifts from the type. */
export const PROFILE_SELECT_COLUMNS = 'id, name, protocol, endpoint, region, bucket, path_style, network, storage_class, custom_headers, verify_editor_writes, created_at, updated_at';

/** Row shape of `profiles` (credentials column intentionally omitted). */
export interface ConnectionRow {
  /** MVCC revision captured with this profile snapshot, when available. */
  profile_revision?: string;
  id: string;
  name: string;
  protocol: 's3' | 'sftp';
  endpoint: string;
  region: string;
  bucket: string;
  path_style: boolean;
  /**
   * Stored route. After migration every row is `server`: signed requests leave
   * from the Galiot process. A leftover `user` value is not a live route.
   */
  network: 'server' | 'user';
  storage_class: string | null;
  /** Extra request headers for this connection; null when none are set. */
  custom_headers: Record<string, string> | string | null;
  /** Local opt-in; absent in older backups and imported connection data. */
  verify_editor_writes?: boolean;
  created_at: Date | string;
  updated_at: Date | string;
}

/** Row shape of `objects_cache` entries rendered by the explorer. */
export interface ObjectRow {
  id: number;
  profile_id: string;
  bucket: string;
  key: string;
  prefix: string;
  filename: string;
  is_dir: boolean;
  size: number;
  etag: string | null;
  last_modified: Date | string | null;
  storage_class: string | null;
  content_type: string | null;
}
