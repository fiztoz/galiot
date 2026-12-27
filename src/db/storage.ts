/**
 * Where the PGlite worker keeps a database, and how it picks the place.
 *
 * PGlite has two durable browser backends. OPFS-AHP (`opfs-ahp://<name>`)
 * keeps a directory `<name>` in the OPFS root and needs sync access handles,
 * which Safari caps at 252 while Postgres opens more files than that, so the
 * WebKit engine always uses IndexedDB (see `opfsAhpUnsupportedEngine`). The
 * IndexedDB backend (`idb://<name>`) keeps one IndexedDB database named
 * `/pglite/<name>` (PGlite mounts IDBFS at `/pglite/<dataDir>`, and IDBFS names
 * the database after the mount point).
 *
 * The rule that matters most: a database that already exists in OPFS is never
 * swapped for a new, empty IndexedDB one. If it cannot be opened, the error is
 * rethrown so the "close your other tabs" screen appears.
 *
 * A fresh-location OPFS-AHP attempt is bounded by `OPFS_AHP_ATTEMPT_DEADLINE_MS`.
 * The engine whose handle pool runs dry leaves `PGlite.create` pending instead
 * of rejecting, so the guard is a deadline and not a `catch`. A hang is raised
 * as `OpfsAhpHangError` and is never worked around in place: the abandoned
 * attempt may still be writing, so the worker records IndexedDB and closes
 * itself (`src/workers/pglite.worker.ts`), which frees its handles. The first
 * hang also switches every later fresh location in that tab to IndexedDB.
 *
 * Every helper takes its browser dependencies as parameters, so the tests can
 * pass fakes. `browserStorageEnv` builds the real ones inside the worker.
 */

export type StorageBackend = 'opfs' | 'idb';
export type ExistingDatabase = StorageBackend | 'both' | null;

/** JSON file in the OPFS root that records which backend holds each database. */
export const STORAGE_MARKER_FILE = 'galiot-storage.json';
/** Key of the marker in the small IndexedDB store, used when OPFS is absent. */
export const STORAGE_MARKER_KEY = 'galiot-storage';
/**
 * Key of the recovery note in the same small IndexedDB store. It is written
 * after an OPFS-AHP attempt hung, when the OPFS marker file may be out of
 * reach because the abandoned attempt still holds the handles.
 */
export const STORAGE_RECOVERY_KEY = 'galiot-storage-recovery';
/** Galiot's own small IndexedDB database for the marker. Not a PGlite database. */
export const STORAGE_MARKER_IDB_NAME = 'galiot-storage';
const STORAGE_MARKER_IDB_STORE = 'marker';
/** The object store Emscripten's IDBFS, and so PGlite, keeps its files in. */
const IDBFS_STORE = 'FILE_DATA';

/** PGlite's OPFS-AHP state file, present in every directory it has opened. */
const PGLITE_STATE_FILE = 'state.txt';
/** initdb writes this file into PGDATA; the AHP state file then records its name. */
const COMPLETED_DATABASE_FILE = 'PG_VERSION';

/**
 * How long a fresh-location OPFS-AHP attempt may stay unsettled before it is
 * treated as hung. initdb normally finishes well inside this; the deadline
 * only exists for the engines where `PGlite.create` never settles at all.
 */
export const OPFS_AHP_ATTEMPT_DEADLINE_MS = 12_000;

/**
 * Engines where an OPFS-AHP attempt has already hung in this tab. A hang is a
 * property of the engine, not of one database name, so no later fresh location
 * pays the deadline again.
 */
let opfsAhpHungHere = false;

/** Test hook: forget that an OPFS-AHP attempt hung in this tab. */
export function resetOpfsAhpHang(): void {
  opfsAhpHungHere = false;
}

/** Raised for a fresh-location OPFS-AHP attempt that never settles. */
export class OpfsAhpHangError extends Error {
  constructor(ms: number) {
    super(`PGlite.create did not settle within ${ms / 1000} seconds: this engine cannot open an OPFS-AHP database.`);
    this.name = 'OpfsAhpHangError';
  }
}

/**
 * Rejects with `OpfsAhpHangError` when `attempt` has not settled within `ms`.
 * The attempt itself cannot be cancelled, so it is abandoned: its handles stay
 * held and the caller must not use the database it may still create. `ms <= 0`
 * or `ms === Infinity` keeps the bare attempt, for a caller that wants no
 * deadline at all.
 */
function withDeadline<DB>(attempt: Promise<DB>, ms: number): Promise<DB> {
  if (!(ms > 0) || ms === Infinity) return attempt;
  return new Promise<DB>((resolve, reject) => {
    const timer = setTimeout(() => reject(new OpfsAhpHangError(ms)), ms);
    attempt.then(
      (value) => { clearTimeout(timer); resolve(value); },
      (err) => { clearTimeout(timer); reject(err); },
    );
  });
}

/** The IndexedDB database name PGlite's IDB backend uses for `idb://<name>`. */
export function idbDatabaseName(name: string): string {
  return `/pglite/${name}`;
}

/** The PGlite `dataDir` for a database `name` on `backend`. */
export function dataDirFor(backend: StorageBackend, name: string): string {
  return backend === 'opfs' ? `opfs-ahp://${name}` : `idb://${name}`;
}

/** The parts of a `FileSystemFileHandle` these helpers use. */
export interface OpfsFileLike {
  getFile(): Promise<{ text(): Promise<string>; lastModified?: number }>;
  createWritable?: () => Promise<{ write(data: string): Promise<void>; close(): Promise<void> }>;
  createSyncAccessHandle?: () => Promise<{
    truncate(size: number): void;
    write(data: Uint8Array, options?: { at?: number }): number;
    flush(): void;
    close(): void;
  }>;
}

/** The parts of a `FileSystemDirectoryHandle` these helpers use. */
export interface OpfsDirectoryLike {
  getDirectoryHandle(name: string, options?: { create?: boolean }): Promise<OpfsDirectoryLike>;
  getFileHandle(name: string, options?: { create?: boolean }): Promise<OpfsFileLike>;
  removeEntry(name: string, options?: { recursive?: boolean }): Promise<void>;
}

/** A place that holds the marker text. */
export interface MarkerStore {
  read(): Promise<string | null>;
  write(text: string): Promise<void>;
  /** Reads one key, for the recovery note. Optional so the tests can omit it. */
  readKey?(key: string): Promise<string | null>;
  /** Writes one key, for the recovery note. Optional so the tests can omit it. */
  writeKey?(key: string, text: string): Promise<void>;
}

/** Browser dependencies, passed in so tests can replace each one. */
export interface StorageEnv<DB> {
  /** The OPFS root, or null when OPFS is unavailable here. */
  getOpfsRoot(): Promise<OpfsDirectoryLike | null>;
  /** `indexedDB.databases()`, or null where the browser does not have it. */
  listIdbDatabases: (() => Promise<ReadonlyArray<{ name?: string }>>) | null;
  /** The small IndexedDB marker store, used only when OPFS is absent. */
  idbMarker: MarkerStore | null;
  /**
   * Whether OPFS-AHP is usable here: sync access handles exist and the engine
   * does not cap them below what PGlite needs (see `opfsAhpUnsupportedEngine`).
   */
  syncAccessHandles: boolean;
  /** Opens a database, normally `PGlite.create(dataDir, options)`. */
  create(dataDir: string): Promise<DB>;
  /**
   * How long the fresh-location OPFS-AHP attempt may stay unsettled before it
   * counts as hung. Defaults to `OPFS_AHP_ATTEMPT_DEADLINE_MS` and may be
   * Infinity, in which case the attempt is awaited with no deadline.
   */
  opfsAttemptDeadlineMs?: number;
  log?(message: string): void;
}

/** The opened database and how it was chosen. */
export interface ChosenDatabase<DB> {
  backend: StorageBackend;
  dataDir: string;
  db: DB;
  /** `marker`: recorded earlier; `existing`: found on disk; `fresh`: new location. */
  source: 'marker' | 'existing' | 'fresh';
}

function errorName(err: unknown): string {
  return err instanceof Error || (typeof err === 'object' && err !== null && 'name' in err)
    ? String((err as { name: unknown }).name)
    : '';
}

function describeError(err: unknown): string {
  return err instanceof Error ? `${err.name}: ${err.message}` : String(err);
}

/** NotFoundError (absent) and TypeMismatchError (a file, not a directory) both mean "no such entry". */
function isMissingEntry(err: unknown): boolean {
  const name = errorName(err);
  return name === 'NotFoundError' || name === 'TypeMismatchError';
}

async function getDirectory(root: OpfsDirectoryLike, name: string): Promise<OpfsDirectoryLike | null> {
  try {
    return await root.getDirectoryHandle(name);
  } catch (err) {
    if (isMissingEntry(err)) return null;
    // An unexpected failure is not proof that nothing is there.
    throw err;
  }
}

async function getFile(dir: OpfsDirectoryLike, name: string): Promise<OpfsFileLike | null> {
  try {
    return await dir.getFileHandle(name);
  } catch (err) {
    if (isMissingEntry(err)) return null;
    throw err;
  }
}

/**
 * Whether the OPFS root holds a PGlite directory `<name>`. Looks at the entries
 * only: it never opens the database or takes an access handle.
 */
export async function opfsHasDatabase(root: OpfsDirectoryLike, name: string): Promise<boolean> {
  const dir = await getDirectory(root, name);
  if (!dir) return false;
  return (await getFile(dir, PGLITE_STATE_FILE)) !== null;
}

/**
 * Whether the OPFS directory `<name>` records a finished initdb: true, false,
 * or null when its state file exists but cannot be read (for example while a
 * failed PGlite instance still holds its access handle).
 */
export async function opfsHasCompletedDatabase(root: OpfsDirectoryLike, name: string): Promise<boolean | null> {
  const dir = await getDirectory(root, name);
  if (!dir) return false;
  const state = await getFile(dir, PGLITE_STATE_FILE);
  if (!state) return false;
  try {
    return (await (await state.getFile()).text()).includes(COMPLETED_DATABASE_FILE);
  } catch {
    return null;
  }
}

/**
 * Whether the OPFS directory `<name>` was started by PGlite and never got a
 * database: a state file that reads and parses, without `PG_VERSION`. This one
 * decides a deletion, so anything unclear is false: no state file, one that
 * cannot be read, or one that is empty or damaged.
 */
export async function opfsHasUnfinishedDatabase(root: OpfsDirectoryLike, name: string): Promise<boolean> {
  const dir = await getDirectory(root, name);
  const state = dir ? await getFile(dir, PGLITE_STATE_FILE) : null;
  if (!state) return false;
  try {
    const text = await (await state.getFile()).text();
    if (text.includes(COMPLETED_DATABASE_FILE)) return false;
    // Line 1 is PGlite's state object; its log entries follow.
    const parsed = JSON.parse(text.split('\n')[0] ?? '') as { root?: unknown } | null;
    return typeof parsed?.root === 'object' && parsed.root !== null;
  } catch {
    return false;
  }
}

/**
 * When the OPFS database `<name>` was last written (ms since 1970): `missing`
 * when there is no such directory, null when that cannot be told. PGlite
 * rewrites its state file each time it opens the database, so this one file
 * shows any later use.
 */
export async function opfsLastWrite(root: OpfsDirectoryLike, name: string): Promise<number | 'missing' | null> {
  const dir = await getDirectory(root, name);
  if (!dir) return 'missing';
  const state = await getFile(dir, PGLITE_STATE_FILE);
  if (!state) return null;
  try {
    return (await state.getFile()).lastModified || null;
  } catch {
    return null;
  }
}

/**
 * Whether IndexedDB holds the PGlite database `/pglite/<name>`. Returns null
 * ("unknown") where `indexedDB.databases()` is missing: opening the database to
 * find out would create it.
 */
export async function idbHasDatabase(
  name: string,
  listIdbDatabases: StorageEnv<unknown>['listIdbDatabases'],
): Promise<boolean | null> {
  if (!listIdbDatabases) return null;
  const wanted = idbDatabaseName(name);
  return (await listIdbDatabases()).some((info) => info.name === wanted);
}

async function detect(root: OpfsDirectoryLike | null, name: string, env: StorageEnv<unknown>): Promise<ExistingDatabase> {
  const opfs = root ? await opfsHasDatabase(root, name) : false;
  const idb = (await idbHasDatabase(name, env.listIdbDatabases)) === true;
  if (opfs && idb) return 'both';
  if (opfs) return 'opfs';
  if (idb) return 'idb';
  return null;
}

/**
 * Which backends already hold a database `name`: `opfs`, `idb`, `both`, or
 * null. Inspects directory entries and `indexedDB.databases()`; never opens a
 * database. Where `indexedDB.databases()` is missing, IndexedDB counts as not
 * found.
 */
export async function existingDatabase(name: string, env: StorageEnv<unknown>): Promise<ExistingDatabase> {
  return detect(await env.getOpfsRoot(), name, env);
}

type MarkerMap = Partial<Record<string, StorageBackend>>;

function parseMarker(text: string | null, log: (message: string) => void): MarkerMap {
  if (text === null) return {};
  try {
    const parsed = JSON.parse(text) as { databases?: unknown };
    const databases = parsed?.databases;
    if (typeof databases !== 'object' || databases === null) return {};
    const map: MarkerMap = {};
    for (const [key, value] of Object.entries(databases)) {
      if (value === 'opfs' || value === 'idb') map[key] = value;
    }
    return map;
  } catch {
    log(`Ignoring an unreadable ${STORAGE_MARKER_FILE}.`);
    return {};
  }
}

function serializeMarker(map: MarkerMap): string {
  return JSON.stringify({ version: 1, databases: map });
}

/** The recovery note the worker leaves after an OPFS-AHP attempt hung. */
export interface StorageRecovery {
  /** The backend to use for fresh locations in every later load. */
  backend: StorageBackend;
  reason: 'opfs-ahp-hang';
}

/**
 * Reads the recovery note left after a hung OPFS-AHP attempt, or null. Only
 * the small IndexedDB store is consulted: the point of the note is to work
 * when OPFS writing cannot be reached.
 */
export async function readStorageRecovery(env: StorageEnv<unknown>): Promise<StorageRecovery | null> {
  if (!env.idbMarker) return null;
  let text: string | null;
  try {
    text = await env.idbMarker.readKey?.(STORAGE_RECOVERY_KEY) ?? null;
  } catch (err) {
    env.log?.(`Could not read the storage recovery note: ${describeError(err)}`);
    return null;
  }
  if (!text) return null;
  try {
    const parsed = JSON.parse(text) as { backend?: unknown };
    return parsed.backend === 'idb' || parsed.backend === 'opfs'
      ? { backend: parsed.backend, reason: 'opfs-ahp-hang' }
      : null;
  } catch {
    env.log?.('Ignoring an unreadable storage recovery note.');
    return null;
  }
}

/**
 * Records that OPFS-AHP hangs here: the marker first (so the next load opens
 * IndexedDB directly), then the IndexedDB recovery note as a backup for when
 * the marker cannot be written. Both failures are logged, never thrown: the
 * worker closes either way.
 */
export async function recordStorageRecovery(name: string, env: StorageEnv<unknown>): Promise<void> {
  const note: StorageRecovery = { backend: 'idb', reason: 'opfs-ahp-hang' };
  try {
    await recordStorageBackend(name, 'idb', env);
  } catch (err) {
    env.log?.(`Could not record the storage choice after a hang: ${describeError(err)}`);
  }
  if (!env.idbMarker) return;
  try {
    await env.idbMarker.writeKey?.(STORAGE_RECOVERY_KEY, JSON.stringify(note));
  } catch (err) {
    env.log?.(`Could not write the storage recovery note: ${describeError(err)}`);
  }
}

async function readMarkerText(root: OpfsDirectoryLike | null, env: StorageEnv<unknown>): Promise<string | null> {
  if (root) {
    const file = await getFile(root, STORAGE_MARKER_FILE);
    return file ? (await file.getFile()).text() : null;
  }
  return env.idbMarker ? env.idbMarker.read() : null;
}

async function writeOpfsText(file: OpfsFileLike, text: string): Promise<void> {
  if (typeof file.createWritable === 'function') {
    const writable = await file.createWritable();
    await writable.write(text);
    await writable.close();
    return;
  }
  if (typeof file.createSyncAccessHandle === 'function') {
    // Safari had sync access handles in workers before it had createWritable.
    const handle = await file.createSyncAccessHandle();
    try {
      handle.truncate(0);
      handle.write(new TextEncoder().encode(text), { at: 0 });
      handle.flush();
    } finally {
      handle.close();
    }
    return;
  }
  throw new Error('This browser cannot write OPFS files.');
}

async function writeMarkerText(root: OpfsDirectoryLike | null, env: StorageEnv<unknown>, text: string): Promise<void> {
  if (root) {
    await writeOpfsText(await root.getFileHandle(STORAGE_MARKER_FILE, { create: true }), text);
    return;
  }
  if (env.idbMarker) {
    await env.idbMarker.write(text);
    return;
  }
  throw new Error('No place to record the storage marker.');
}

async function recordChoice(
  root: OpfsDirectoryLike | null,
  env: StorageEnv<unknown>,
  marker: MarkerMap,
  name: string,
  backend: StorageBackend,
): Promise<void> {
  try {
    await writeMarkerText(root, env, serializeMarker({ ...marker, [name]: backend }));
  } catch (err) {
    // Detection still finds the database on the next load; the marker only
    // makes the choice explicit.
    env.log?.(`Could not record the storage choice for ${name}: ${describeError(err)}`);
  }
}

/**
 * Records `backend` as the choice for `name`, so the next load opens it
 * directly. Used when a backend had to be given up before a database could be
 * opened there (a hung OPFS-AHP attempt). A marker that cannot be written is
 * logged, not thrown: detection still finds the database on the next load.
 */
export async function recordStorageBackend(
  name: string,
  backend: StorageBackend,
  env: StorageEnv<unknown>,
): Promise<void> {
  const log = env.log ?? (() => {});
  const root = await env.getOpfsRoot();
  let marker: MarkerMap = {};
  try {
    marker = parseMarker(await readMarkerText(root, env), log);
  } catch (err) {
    log(`Could not read the storage marker: ${describeError(err)}`);
  }
  await recordChoice(root, env, marker, name, backend);
}

/**
 * Picks the backend for database `name`, opens it there and returns it.
 *
 * 1. A marker for `name` wins.
 * 2. Otherwise a database that exists in exactly one backend is reused. When
 *    both hold one, OPFS wins and a warning is logged. An OPFS directory whose
 *    state file shows initdb never finished holds no data and does not count:
 *    alone it means a fresh location, next to IndexedDB it means IndexedDB. A
 *    state file that cannot be read still counts as a database.
 * 3. Otherwise, for a fresh location, OPFS-AHP is tried when the OPFS root
 *    exists and OPFS-AHP is usable (`syncAccessHandles`). If the attempt
 *    rejects, the directory it created is removed (only when its state file
 *    shows no finished database) and IndexedDB is used; an attempt that did
 *    finish initdb is rethrown instead. If the attempt does not settle at all
 *    within `OPFS_AHP_ATTEMPT_DEADLINE_MS`, `OpfsAhpHangError` is thrown and
 *    the caller decides, because the abandoned attempt may still be writing.
 * 4. The choice is recorded in the marker.
 *
 * The deadline applies to step 3 only. An existing database (step 2) and a
 * recorded choice (step 1) are awaited with no deadline: those are known to
 * have opened before, and a user waiting on a large open is not a hang.
 *
 * An existing OPFS database that fails to open is rethrown, never replaced by
 * IndexedDB.
 */
export async function chooseDataDir<DB>(name: string, env: StorageEnv<DB>): Promise<ChosenDatabase<DB>> {
  const log = env.log ?? (() => {});
  const root = await env.getOpfsRoot();

  let marker: MarkerMap = {};
  try {
    marker = parseMarker(await readMarkerText(root, env), log);
  } catch (err) {
    // Without the marker, detection below still refuses to hide OPFS data.
    log(`Could not read the storage marker: ${describeError(err)}`);
  }

  const recorded = marker[name];
  if (recorded) {
    return { backend: recorded, dataDir: dataDirFor(recorded, name), db: await env.create(dataDirFor(recorded, name)), source: 'marker' };
  }

  let existing = await detect(root, name, env);
  if ((existing === 'opfs' || existing === 'both') && root && (await opfsHasCompletedDatabase(root, name)) === false) {
    // What a stalled OPFS-AHP attempt leaves (Safari). Reopening it as existing
    // would skip the `syncAccessHandles` check and hang again on every load.
    log(`The OPFS directory "${name}" never finished its setup; not reusing it.`);
    existing = existing === 'both' ? 'idb' : null;
  }
  if (existing) {
    if (existing === 'both') {
      log(`Both OPFS and IndexedDB hold a database "${name}"; using OPFS.`);
    }
    const backend: StorageBackend = existing === 'idb' ? 'idb' : 'opfs';
    // No fallback here: an existing database that will not open is an error.
    const db = await env.create(dataDirFor(backend, name));
    await recordChoice(root, env, marker, name, backend);
    return { backend, dataDir: dataDirFor(backend, name), db, source: 'existing' };
  }

  let backend: StorageBackend = 'idb';
  let db: DB | undefined;
  if (root && env.syncAccessHandles && !opfsAhpHungHere) {
    const existedBefore = (await getDirectory(root, name)) !== null;
    try {
      db = await withDeadline(
        env.create(dataDirFor('opfs', name)),
        env.opfsAttemptDeadlineMs ?? OPFS_AHP_ATTEMPT_DEADLINE_MS,
      );
      backend = 'opfs';
    } catch (err) {
      // A hang is not a rejection: the attempt is abandoned, so nothing may be
      // cleaned up or worked around on top of it. PGlite may still be running
      // initdb on that directory and holding its sync access handles, and two
      // instances in one worker is exactly what the choice avoids.
      if (err instanceof OpfsAhpHangError) {
        // A hang is the engine's, not this name's: no later fresh location in
        // this tab should wait for it again.
        opfsAhpHungHere = true;
        log(`OPFS-AHP did not settle for "${name}" (${describeError(err)}); this engine cannot open an OPFS-AHP database.`);
        throw err;
      }
      // The location held no PGlite files before this attempt, so whatever is
      // there now came from it and holds no user data. Still, a finished
      // database is never deleted or bypassed: the error surfaces instead.
      const completed = await opfsHasCompletedDatabase(root, name);
      if (completed === true) throw err;
      if (existedBefore) {
        log(`Left the OPFS directory "${name}" in place: it existed before this attempt.`);
      } else if (completed === null) {
        log(`Left the failed OPFS attempt "${name}" in place: its state file could not be read.`);
      } else {
        try {
          await root.removeEntry(name, { recursive: true });
        } catch (removeErr) {
          log(`Could not remove the failed OPFS attempt "${name}": ${describeError(removeErr)}`);
        }
      }
      log(`OPFS-AHP could not open "${name}" (${describeError(err)}); using IndexedDB.`);
    }
  } else {
    log(!root
      ? `OPFS is unavailable; using IndexedDB for "${name}".`
      : opfsAhpHungHere
        ? `OPFS-AHP hung earlier in this tab; using IndexedDB for "${name}".`
        : `OPFS-AHP is not usable in this browser; using IndexedDB for "${name}".`);
  }

  db ??= await env.create(dataDirFor('idb', name));
  await recordChoice(root, env, marker, name, backend);
  return { backend, dataDir: dataDirFor(backend, name), db, source: 'fresh' };
}

/**
 * Deletes the IndexedDB database `name`. A connection in another tab blocks the
 * request, which then stays pending for as long as that tab is open, so a
 * blocked deletion rejects instead of waiting for it.
 */
export function deleteIdbDatabase(factory: Pick<IDBFactory, 'deleteDatabase'>, name: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const request = factory.deleteDatabase(name);
    request.onsuccess = () => resolve();
    request.onerror = () => reject(request.error ?? new Error(`Could not delete ${name}.`));
    request.onblocked = () => reject(new Error(`${name} is still open in another tab.`));
  });
}

/**
 * When the PGlite database `name` in IndexedDB was last written (ms since
 * 1970): `missing` when there is none, null when that cannot be told. PGlite's
 * file store (Emscripten IDBFS) keeps each file's modification time in an index.
 */
export function idbLastWrite(factory: Pick<IDBFactory, 'open'>, name: string): Promise<number | 'missing' | null> {
  return new Promise((resolve, reject) => {
    const request = factory.open(name);
    let missing = false;
    request.onupgradeneeded = () => {
      // Opening would create it. Aborting leaves nothing behind.
      missing = true;
      request.transaction?.abort();
    };
    request.onerror = () => {
      if (missing) resolve('missing');
      else reject(request.error ?? new Error(`Could not open ${name}.`));
    };
    request.onsuccess = () => {
      const db = request.result;
      const done = (value: number | null) => { db.close(); resolve(value); };
      try {
        const newest = db.transaction(IDBFS_STORE, 'readonly').objectStore(IDBFS_STORE)
          .index('timestamp').openKeyCursor(null, 'prev');
        newest.onsuccess = () => {
          const key = newest.result?.key;
          done(key instanceof Date ? key.getTime() || null : null);
        };
        newest.onerror = () => done(null);
      } catch {
        // Not the layout PGlite writes.
        done(null);
      }
    };
  });
}

/** The marker store backed by Galiot's own small IndexedDB database. */
export function indexedDbMarkerStore(factory: IDBFactory): MarkerStore {
  const open = () => new Promise<IDBDatabase>((resolve, reject) => {
    const request = factory.open(STORAGE_MARKER_IDB_NAME, 1);
    request.onupgradeneeded = () => {
      request.result.createObjectStore(STORAGE_MARKER_IDB_STORE);
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error('Could not open the storage marker store.'));
  });
  const readKey = async (key: string) => {
    const db = await open();
    try {
      return await new Promise<string | null>((resolve, reject) => {
        const request = db.transaction(STORAGE_MARKER_IDB_STORE, 'readonly')
          .objectStore(STORAGE_MARKER_IDB_STORE)
          .get(key);
        request.onsuccess = () => resolve(typeof request.result === 'string' ? request.result : null);
        request.onerror = () => reject(request.error ?? new Error('Could not read the storage marker.'));
      });
    } finally {
      db.close();
    }
  };
  const writeKey = async (key: string, text: string) => {
    const db = await open();
    try {
      await new Promise<void>((resolve, reject) => {
        const tx = db.transaction(STORAGE_MARKER_IDB_STORE, 'readwrite');
        tx.objectStore(STORAGE_MARKER_IDB_STORE).put(text, key);
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error ?? new Error('Could not write the storage marker.'));
        tx.onabort = () => reject(tx.error ?? new Error('Writing the storage marker was aborted.'));
      });
    } finally {
      db.close();
    }
  };
  return {
    read: () => readKey(STORAGE_MARKER_KEY),
    write: (text) => writeKey(STORAGE_MARKER_KEY, text),
    readKey,
    writeKey,
  };
}

/**
 * Whether `userAgent` is the WebKit engine, where OPFS-AHP cannot work. This is
 * the cheap half of the guard: it keeps every WebKit engine from paying the
 * `OPFS_AHP_ATTEMPT_DEADLINE_MS` wait that the deadline alone would add. The
 * deadline covers the engines this sniff cannot know about (a future WebKit
 * build, a Chromium build with a lower handle cap, an unidentified fork). Safari
 * caps sync access handles at 252 (docs/STACK_DECISION.md §11 item 5, citing
 * PGlite's Filesystems docs) and PGlite's opfs-ahp opens a pool of 1000. It does
 * not reject there: each refused handle leaves a pool promise pending, so
 * `PGlite.create` never settles and trying first, then falling back, is
 * impossible. Every iOS browser (CriOS, FxiOS, EdgiOS) is WebKit as well.
 */
export function opfsAhpUnsupportedEngine(userAgent: string): boolean {
  return userAgent.includes('AppleWebKit') && !/Chrome\/|Chromium\/|Edg\//.test(userAgent);
}

/** The real browser dependencies, for use inside the PGlite worker. */
export function browserStorageEnv<DB>(create: (dataDir: string) => Promise<DB>): StorageEnv<DB> {
  const idb = typeof indexedDB === 'undefined' ? null : indexedDB;
  return {
    async getOpfsRoot() {
      try {
        if (typeof navigator !== 'undefined' && typeof navigator.storage?.getDirectory === 'function') {
          return await navigator.storage.getDirectory();
        }
      } catch {
        // OPFS refused (for example in a private window): treat it as absent.
      }
      return null;
    },
    listIdbDatabases: idb && typeof idb.databases === 'function' ? () => idb.databases() : null,
    idbMarker: idb ? indexedDbMarkerStore(idb) : null,
    syncAccessHandles: typeof FileSystemFileHandle !== 'undefined' &&
      typeof (FileSystemFileHandle.prototype as { createSyncAccessHandle?: unknown }).createSyncAccessHandle === 'function' &&
      !(typeof navigator !== 'undefined' && opfsAhpUnsupportedEngine(navigator.userAgent)),
    opfsAttemptDeadlineMs: OPFS_AHP_ATTEMPT_DEADLINE_MS,
    create,
    log: (message) => console.warn(`[galiot storage] ${message}`),
  };
}
