import { PGliteWorker } from '@electric-sql/pglite/worker';
import { live } from '@electric-sql/pglite/live';
import type { PGliteWithLive } from '@electric-sql/pglite/live';
import { SCHEMA_VERSION } from './migrations';
import { DB_UPGRADE_CHANNEL, isUpgradeEvent, LegacyMigrationError, type UpgradeEvent, type UpgradeRequest } from './legacyMigration';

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
  constructor(
    readonly stored: string | null,
    readonly expected: number = SCHEMA_VERSION,
    /** The leader's `server_version_num`, set when its engine is too old. */
    readonly serverVersion: number | null = null,
  ) {
    super(
      serverVersion !== null
        ? `The local database runs PostgreSQL ${Math.floor(serverVersion / 10000)}; this build needs PostgreSQL ${Math.floor(MIN_SERVER_VERSION_NUM / 10000)}.`
        : stored === null
          ? `The local database has no schema version; this build expects ${expected}.`
          : `The local database uses schema ${stored}; this build expects ${expected}.`,
    );
    this.name = 'BuildMismatchError';
  }
}

/**
 * The engine this build's database runs: PostgreSQL 19 (PGlite 0.6). Builds
 * from before the upgrade share the election id and schema version 11, so
 * the engine is what tells their PostgreSQL 18 leader apart.
 */
export const MIN_SERVER_VERSION_NUM = 190000;

/** Whether the stored `_meta.schema_version` value is the one this build runs. */
export function schemaVersionMatches(stored: string | null | undefined, expected: number = SCHEMA_VERSION): boolean {
  if (stored === null || stored === undefined || !/^\d+$/.test(stored.trim())) return false;
  return Number(stored) === expected;
}

/**
 * Throws `BuildMismatchError` unless the shared database matches this build:
 * the leader must run PostgreSQL 19 and store this build's schema version. A
 * leader of an older build serves the PostgreSQL 18 database, and writes made
 * there would never reach the migrated one.
 */
export async function assertSchemaVersion(db: Pick<AppDB, 'query'>): Promise<void> {
  const { rows } = await db.query<{ value: string | null; server_version_num: string }>(
    `SELECT (SELECT value FROM _meta WHERE key = 'schema_version') AS value,
            current_setting('server_version_num') AS server_version_num`,
  );
  const stored = rows[0]?.value ?? null;
  const serverVersion = Number(rows[0]?.server_version_num);
  if (!(serverVersion >= MIN_SERVER_VERSION_NUM)) {
    throw new BuildMismatchError(stored, SCHEMA_VERSION, Number.isFinite(serverVersion) ? serverVersion : 0);
  }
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

/** The parts of a `BroadcastChannel` the startup watch uses. */
export interface UpgradeChannelLike {
  postMessage(message: UpgradeRequest): void;
  addEventListener(type: 'message', listener: (event: { data: unknown }) => void): void;
  removeEventListener(type: 'message', listener: (event: { data: unknown }) => void): void;
}

export interface Clock {
  setTimeout(callback: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

const realClock: Clock = {
  setTimeout: (callback, ms) => setTimeout(callback, ms),
  clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

/** How long the worker may take to become ready outside a migration. */
export const READY_DEADLINE_MS = 30_000;
/** How long a migration may run before this tab stops waiting. */
export const MIGRATION_DEADLINE_MS = 5 * 60_000;

export interface StartupWatch {
  /** Rejects on a missed deadline, a reported migration failure, or `fail()`. */
  failure: Promise<never>;
  fail(error: Error): void;
  dispose(): void;
}

/**
 * Deadlines for a tab waiting on the database worker. While the worker
 * reports a migration, the 30 s deadline is suspended and a 5-minute ceiling
 * applies instead; the 30 s deadline starts again when it is done. A reported
 * failure rejects with `LegacyMigrationError`. It first asks the worker for
 * its current phase, so a tab opened mid-migration learns it too.
 */
export function watchDatabaseStartup(
  channel: UpgradeChannelLike | null,
  clock: Clock = realClock,
  readyMs = READY_DEADLINE_MS,
  migrationMs = MIGRATION_DEADLINE_MS,
): StartupWatch {
  let reject: (error: Error) => void = () => {};
  let settled = false;
  const failure = new Promise<never>((_, rejectFailure) => {
    reject = rejectFailure;
  });
  // The caller races this; the handler only keeps a late failure from being
  // reported as unhandled.
  failure.catch(() => {});

  let readyTimer: unknown = null;
  let migrationTimer: unknown = null;
  const clearTimers = () => {
    if (readyTimer !== null) clock.clearTimeout(readyTimer);
    if (migrationTimer !== null) clock.clearTimeout(migrationTimer);
    readyTimer = null;
    migrationTimer = null;
  };
  const fail = (error: Error) => {
    if (settled) return;
    settled = true;
    clearTimers();
    reject(error);
  };
  const startReadyDeadline = () => {
    readyTimer = clock.setTimeout(
      () => fail(new Error(`The database worker did not become ready within ${readyMs / 1000} seconds.`)),
      readyMs,
    );
  };

  const onMessage = (event: { data: unknown }) => {
    if (settled || !isUpgradeEvent(event.data)) return;
    const message: UpgradeEvent = event.data;
    if (message.phase === 'migrating') {
      if (readyTimer !== null) clock.clearTimeout(readyTimer);
      readyTimer = null;
      migrationTimer ??= clock.setTimeout(
        () => fail(new Error(`The local database upgrade did not finish within ${migrationMs / 60_000} minutes.`)),
        migrationMs,
      );
    } else if (message.phase === 'done') {
      clearTimers();
      startReadyDeadline();
    } else if (message.phase === 'failed') {
      fail(new LegacyMigrationError(message.reason, message.detail));
    }
  };

  startReadyDeadline();
  channel?.addEventListener('message', onMessage);
  channel?.postMessage({ request: 'status' });

  return {
    failure,
    fail,
    dispose() {
      settled = true;
      clearTimers();
      channel?.removeEventListener('message', onMessage);
    },
  };
}

let upgradeChannelInstance: BroadcastChannel | null = null;

/** This tab's end of the upgrade channel, or null where BroadcastChannel is missing. */
function upgradeChannel(): BroadcastChannel | null {
  if (typeof BroadcastChannel === 'undefined') return null;
  upgradeChannelInstance ??= new BroadcastChannel(DB_UPGRADE_CHANNEL);
  return upgradeChannelInstance;
}

/**
 * Calls back for each upgrade event the database worker posts, whichever tab
 * it runs in. Returns an unsubscribe function.
 */
export function onDatabaseUpgrade(listener: (event: UpgradeEvent) => void): () => void {
  const channel = upgradeChannel();
  if (!channel) return () => {};
  const handler = (event: MessageEvent) => {
    if (isUpgradeEvent(event.data)) listener(event.data);
  };
  channel.addEventListener('message', handler);
  return () => channel.removeEventListener('message', handler);
}

/**
 * "Start fresh" after a failed migration. The worker records that the old
 * database will not be migrated, then tells every tab to reload. The old data
 * stays on this device.
 */
export function requestStartFresh(): void {
  upgradeChannel()?.postMessage({ request: 'skip' } satisfies UpgradeRequest);
}

/** How long a tab waits for the worker to answer a retry before it reloads itself. */
export const RETRY_REPLY_MS = 5_000;

/**
 * Asks the database worker to try the failed upgrade again. The worker runs in
 * one tab only (the leader), and a reload in any other tab reconnects to the
 * same stuck worker, so a retry goes over the channel. The worker answers with
 * `reload`, which reloads every tab (any upgrade event counts as an answer).
 * If nothing answers within `replyMs`
 * the leader is gone, so this reloads the tab, which elects a new leader that
 * runs the upgrade again. Returns a function that cancels the wait.
 */
export function retryDatabaseUpgrade(
  channel: UpgradeChannelLike | null,
  reload: () => void,
  clock: Clock = realClock,
  replyMs = RETRY_REPLY_MS,
): () => void {
  if (!channel) {
    reload();
    return () => {};
  }
  let timer: unknown = null;
  const finish = () => {
    if (timer !== null) clock.clearTimeout(timer);
    timer = null;
    channel.removeEventListener('message', onMessage);
  };
  const onMessage = (event: { data: unknown }) => {
    if (isUpgradeEvent(event.data)) finish();
  };
  channel.addEventListener('message', onMessage);
  timer = clock.setTimeout(() => {
    finish();
    reload();
  }, replyMs);
  channel.postMessage({ request: 'retry' });
  return finish;
}

/** The failure screens' Retry: see `retryDatabaseUpgrade`. */
export function requestUpgradeRetry(): void {
  retryDatabaseUpgrade(upgradeChannel(), () => window.location.reload());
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
    // errors, reported upgrade failures and deadlines so init rejects
    // readably and stays retryable. The deadline waits out a migration.
    const startup = watchDatabaseStartup(upgradeChannel());
    const { failure, fail } = startup;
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
      // leader's migrations, so its engine and stored version say which build
      // it runs.
      await Promise.race([assertSchemaVersion(db), failure]);
      watchLeaderSchema(db);
      return db;
    } catch (err) {
      // After a failed migration the leader worker, which may be this one,
      // waits for "Start fresh". Terminating it would leave nobody to record it.
      if (!(err instanceof LegacyMigrationError)) worker.terminate();
      throw err;
    } finally {
      startup.dispose();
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
