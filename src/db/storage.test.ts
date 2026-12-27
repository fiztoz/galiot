import { beforeEach, describe, expect, test } from 'bun:test';
import {
  chooseDataDir, deleteIdbDatabase, existingDatabase, idbDatabaseName, idbLastWrite, OPFS_AHP_ATTEMPT_DEADLINE_MS, OpfsAhpHangError,
  opfsAhpUnsupportedEngine, readStorageRecovery, recordStorageBackend, recordStorageRecovery,
  resetOpfsAhpHang, STORAGE_MARKER_FILE, STORAGE_RECOVERY_KEY,
  type MarkerStore, type OpfsDirectoryLike, type OpfsFileLike, type StorageEnv,
} from './storage';

class FakeFile implements OpfsFileLike {
  constructor(public text = '') {}
  async getFile() {
    const text = this.text;
    return { text: async () => text };
  }
  async createWritable() {
    let next = '';
    return {
      write: async (data: string) => { next += data; },
      close: async () => { this.text = next; },
    };
  }
}

class FakeDirectory implements OpfsDirectoryLike {
  files = new Map<string, FakeFile>();
  dirs = new Map<string, FakeDirectory>();
  /** When set, every entry lookup fails with this error. */
  failWith: Error | null = null;

  async getDirectoryHandle(name: string, options?: { create?: boolean }) {
    if (this.failWith) throw this.failWith;
    let dir = this.dirs.get(name);
    if (!dir) {
      if (this.files.has(name)) throw new DOMException('A file', 'TypeMismatchError');
      if (!options?.create) throw new DOMException('Missing', 'NotFoundError');
      dir = new FakeDirectory();
      this.dirs.set(name, dir);
    }
    return dir;
  }

  async getFileHandle(name: string, options?: { create?: boolean }) {
    if (this.failWith) throw this.failWith;
    let file = this.files.get(name);
    if (!file) {
      if (!options?.create) throw new DOMException('Missing', 'NotFoundError');
      file = new FakeFile();
      this.files.set(name, file);
    }
    return file;
  }

  async removeEntry(name: string, options?: { recursive?: boolean }) {
    const dir = this.dirs.get(name);
    if (dir && (dir.files.size > 0 || dir.dirs.size > 0) && !options?.recursive) {
      throw new DOMException('Not empty', 'InvalidModificationError');
    }
    if (!this.dirs.delete(name) && !this.files.delete(name)) throw new DOMException('Missing', 'NotFoundError');
  }
}

/** What PGlite's OPFS-AHP backend leaves behind: `<name>/state.txt` and `<name>/data/`. */
function addOpfsDatabase(root: FakeDirectory, name: string, completed = true): FakeDirectory {
  const dir = new FakeDirectory();
  dir.files.set('state.txt', new FakeFile(completed
    ? '{"root":{"type":"directory","children":{"PG_VERSION":{"type":"file"}}},"pool":[]}'
    : '{"root":{"type":"directory","children":{}},"pool":[]}'));
  dir.dirs.set('data', new FakeDirectory());
  root.dirs.set(name, dir);
  return dir;
}

class FakeDb {
  constructor(readonly dataDir: string) {}
}

interface Harness {
  env: StorageEnv<FakeDb>;
  root: FakeDirectory;
  idbNames: Set<string>;
  created: string[];
  logs: string[];
  idbMarker: { text: string | null };
  /** The recovery note, kept in its own key like the real marker store. */
  idbRecovery: { text: string | null };
}

function harness(options: {
  opfs?: boolean;
  syncAccessHandles?: boolean;
  databasesApi?: boolean;
  opfsAttemptDeadlineMs?: number;
  create?: (dataDir: string, h: Harness) => Promise<FakeDb>;
} = {}): Harness {
  const root = new FakeDirectory();
  const idbNames = new Set<string>();
  const created: string[] = [];
  const logs: string[] = [];
  const idbMarker = { text: null as string | null };
  const idbRecovery = { text: null as string | null };
  const markerStore: MarkerStore = {
    read: async () => idbMarker.text,
    write: async (text) => { idbMarker.text = text; },
    readKey: async (key) => (key === STORAGE_RECOVERY_KEY ? idbRecovery.text : idbMarker.text),
    writeKey: async (key, text) => {
      if (key === STORAGE_RECOVERY_KEY) idbRecovery.text = text;
      else idbMarker.text = text;
    },
  };
  const h: Harness = {
    root, idbNames, created, logs, idbMarker, idbRecovery,
    env: {
      getOpfsRoot: async () => (options.opfs === false ? null : root),
      listIdbDatabases: options.databasesApi === false
        ? null
        : async () => [...idbNames].map((name) => ({ name, version: 21 })),
      idbMarker: markerStore,
      syncAccessHandles: options.syncAccessHandles ?? true,
      opfsAttemptDeadlineMs: options.opfsAttemptDeadlineMs ?? OPFS_AHP_ATTEMPT_DEADLINE_MS,
      create: async (dataDir) => {
        created.push(dataDir);
        if (options.create) return options.create(dataDir, h);
        return new FakeDb(dataDir);
      },
      log: (message) => logs.push(message),
    },
  };
  return h;
}

function opfsMarker(h: Harness): Record<string, string> | null {
  const file = h.root.files.get(STORAGE_MARKER_FILE);
  return file ? (JSON.parse(file.text) as { databases: Record<string, string> }).databases : null;
}

describe('existingDatabase', () => {
  test('reports OPFS, IndexedDB, both or neither without opening anything', async () => {
    const h = harness();
    expect(await existingDatabase('galiot', h.env)).toBeNull();

    addOpfsDatabase(h.root, 'galiot');
    expect(await existingDatabase('galiot', h.env)).toBe('opfs');

    h.idbNames.add(idbDatabaseName('galiot'));
    expect(await existingDatabase('galiot', h.env)).toBe('both');

    h.root.dirs.delete('galiot');
    expect(await existingDatabase('galiot', h.env)).toBe('idb');
    expect(h.created).toEqual([]);
  });

  test('uses the names PGlite gives its storage', () => {
    expect(idbDatabaseName('galiot')).toBe('/pglite/galiot');
  });

  test('an OPFS directory without PGlite files, or a file with that name, is not a database', async () => {
    const h = harness();
    h.root.dirs.set('galiot', new FakeDirectory());
    expect(await existingDatabase('galiot', h.env)).toBeNull();
    h.root.dirs.delete('galiot');
    h.root.files.set('galiot', new FakeFile('x'));
    expect(await existingDatabase('galiot', h.env)).toBeNull();
  });

  test('treats IndexedDB as unknown where indexedDB.databases() is missing', async () => {
    const h = harness({ databasesApi: false });
    h.idbNames.add(idbDatabaseName('galiot'));
    expect(await existingDatabase('galiot', h.env)).toBeNull();
  });

  test('ignores other databases that only share a prefix', async () => {
    const h = harness();
    h.idbNames.add(idbDatabaseName('galiot-pg19'));
    h.idbNames.add('galiot');
    expect(await existingDatabase('galiot', h.env)).toBeNull();
  });

  test('an unexpected OPFS failure is thrown rather than read as "nothing there"', async () => {
    const h = harness();
    h.root.failWith = new DOMException('Denied', 'SecurityError');
    await expect(existingDatabase('galiot', h.env)).rejects.toMatchObject({ name: 'SecurityError' });
  });
});

describe('chooseDataDir', () => {
  test('reuses an existing OPFS database', async () => {
    const h = harness();
    addOpfsDatabase(h.root, 'galiot');
    const chosen = await chooseDataDir('galiot', h.env);
    expect(chosen).toMatchObject({ backend: 'opfs', dataDir: 'opfs-ahp://galiot', source: 'existing' });
    expect(chosen.db.dataDir).toBe('opfs-ahp://galiot');
    expect(h.created).toEqual(['opfs-ahp://galiot']);
    expect(opfsMarker(h)).toEqual({ galiot: 'opfs' });
  });

  test('prefers OPFS and warns when IndexedDB also holds the database', async () => {
    const h = harness();
    addOpfsDatabase(h.root, 'galiot');
    h.idbNames.add(idbDatabaseName('galiot'));
    const chosen = await chooseDataDir('galiot', h.env);
    expect(chosen).toMatchObject({ backend: 'opfs', source: 'existing' });
    expect(h.created).toEqual(['opfs-ahp://galiot']);
    expect(h.logs.some((line) => /Both OPFS and IndexedDB/.test(line))).toBe(true);
  });

  test('reuses an existing IndexedDB database without trying OPFS', async () => {
    const h = harness();
    h.idbNames.add(idbDatabaseName('galiot'));
    const chosen = await chooseDataDir('galiot', h.env);
    expect(chosen).toMatchObject({ backend: 'idb', dataDir: 'idb://galiot', source: 'existing' });
    expect(h.created).toEqual(['idb://galiot']);
    expect(h.root.dirs.has('galiot')).toBe(false);
    expect(opfsMarker(h)).toEqual({ galiot: 'idb' });
  });

  test('picks OPFS for a fresh location where OPFS-AHP works', async () => {
    const h = harness({
      create: async (dataDir, harnessRef) => {
        if (dataDir.startsWith('opfs-ahp://')) addOpfsDatabase(harnessRef.root, 'galiot');
        return new FakeDb(dataDir);
      },
    });
    const chosen = await chooseDataDir('galiot', h.env);
    expect(chosen).toMatchObject({ backend: 'opfs', dataDir: 'opfs-ahp://galiot', source: 'fresh' });
    expect(h.created).toEqual(['opfs-ahp://galiot']);
    expect(opfsMarker(h)).toEqual({ galiot: 'opfs' });
  });

  test('a fresh location where PGlite.create rejects removes the attempt and picks IndexedDB', async () => {
    const h = harness({
      create: async (dataDir, harnessRef) => {
        if (dataDir.startsWith('opfs-ahp://')) {
          // The way Safari fails: PGlite has started its directory, then runs
          // out of sync access handles before initdb finishes.
          addOpfsDatabase(harnessRef.root, 'galiot', false);
          throw new Error('Too many open sync access handles');
        }
        return new FakeDb(dataDir);
      },
    });
    const chosen = await chooseDataDir('galiot', h.env);
    expect(chosen).toMatchObject({ backend: 'idb', dataDir: 'idb://galiot', source: 'fresh' });
    expect(h.created).toEqual(['opfs-ahp://galiot', 'idb://galiot']);
    expect(h.root.dirs.has('galiot')).toBe(false);
    expect(h.logs.some((line) => /OPFS-AHP could not open "galiot".*Too many open sync access handles/.test(line))).toBe(true);
    expect(opfsMarker(h)).toEqual({ galiot: 'idb' });

    // The marker keeps the next load on IndexedDB without another attempt.
    h.idbNames.add(idbDatabaseName('galiot'));
    h.created.length = 0;
    expect(await chooseDataDir('galiot', h.env)).toMatchObject({ backend: 'idb', source: 'marker' });
    expect(h.created).toEqual(['idb://galiot']);
  });

  test('a failed attempt leaves alone a directory that existed before it', async () => {
    const before = new FakeDirectory();
    const h = harness({
      create: async (dataDir) => {
        if (dataDir.startsWith('opfs-ahp://')) {
          before.files.set('state.txt', new FakeFile('{"root":{"children":{}}}'));
          throw new Error('AHP failed');
        }
        return new FakeDb(dataDir);
      },
    });
    h.root.dirs.set('galiot', before);
    expect(await chooseDataDir('galiot', h.env)).toMatchObject({ backend: 'idb' });
    expect(h.root.dirs.get('galiot')).toBe(before);
  });

  test('a failed attempt whose state file cannot be read is left in place, and IndexedDB is used', async () => {
    const h = harness({
      create: async (dataDir, harnessRef) => {
        if (dataDir.startsWith('opfs-ahp://')) {
          const dir = addOpfsDatabase(harnessRef.root, 'galiot', false);
          dir.files.get('state.txt')!.getFile = async () => { throw new DOMException('Locked', 'NoModificationAllowedError'); };
          throw new Error('AHP failed');
        }
        return new FakeDb(dataDir);
      },
    });
    expect(await chooseDataDir('galiot', h.env)).toMatchObject({ backend: 'idb', source: 'fresh' });
    expect(h.root.dirs.has('galiot')).toBe(true);
    expect(opfsMarker(h)).toEqual({ galiot: 'idb' });
  });

  test('a failed attempt that finished initdb is rethrown and nothing is deleted', async () => {
    const h = harness({
      create: async (dataDir, harnessRef) => {
        if (dataDir.startsWith('opfs-ahp://')) {
          addOpfsDatabase(harnessRef.root, 'galiot', true);
          throw new Error('Extension failed to load');
        }
        return new FakeDb(dataDir);
      },
    });
    await expect(chooseDataDir('galiot', h.env)).rejects.toThrow('Extension failed to load');
    expect(h.created).toEqual(['opfs-ahp://galiot']);
    expect(h.root.dirs.has('galiot')).toBe(true);
    expect(opfsMarker(h)).toBeNull();
  });

  test('an existing OPFS database that fails to open is rethrown with no fallback', async () => {
    const conflict = new DOMException('Access handle is held by another tab', 'NoModificationAllowedError');
    const h = harness({
      create: async (dataDir) => {
        if (dataDir.startsWith('opfs-ahp://')) throw conflict;
        return new FakeDb(dataDir);
      },
    });
    const dir = addOpfsDatabase(h.root, 'galiot');
    await expect(chooseDataDir('galiot', h.env)).rejects.toBe(conflict);
    expect(h.created).toEqual(['opfs-ahp://galiot']);
    expect(h.root.dirs.get('galiot')).toBe(dir);
    expect(opfsMarker(h)).toBeNull();
  });

  test('a marker for OPFS is rethrown on failure too, never replaced by IndexedDB', async () => {
    const h = harness({
      create: async () => { throw new Error('AHP failed'); },
    });
    h.root.files.set(STORAGE_MARKER_FILE, new FakeFile(JSON.stringify({ version: 1, databases: { galiot: 'opfs' } })));
    await expect(chooseDataDir('galiot', h.env)).rejects.toThrow('AHP failed');
    expect(h.created).toEqual(['opfs-ahp://galiot']);
  });

  test('the marker wins over detection', async () => {
    const h = harness();
    addOpfsDatabase(h.root, 'galiot');
    h.root.files.set(STORAGE_MARKER_FILE, new FakeFile(JSON.stringify({ version: 1, databases: { galiot: 'idb' } })));
    const chosen = await chooseDataDir('galiot', h.env);
    expect(chosen).toMatchObject({ backend: 'idb', dataDir: 'idb://galiot', source: 'marker' });
    expect(h.created).toEqual(['idb://galiot']);
  });

  test('keeps the entries of other databases when it records a choice', async () => {
    const h = harness();
    h.root.files.set(STORAGE_MARKER_FILE, new FakeFile(JSON.stringify({ version: 1, databases: { other: 'idb' } })));
    await chooseDataDir('galiot', h.env);
    expect(opfsMarker(h)).toEqual({ other: 'idb', galiot: 'opfs' });
  });

  test('an unreadable marker is ignored and detection still protects OPFS data', async () => {
    const h = harness();
    addOpfsDatabase(h.root, 'galiot');
    h.root.files.set(STORAGE_MARKER_FILE, new FakeFile('not json'));
    expect(await chooseDataDir('galiot', h.env)).toMatchObject({ backend: 'opfs', source: 'existing' });
  });

  test('without sync access handles a fresh location goes straight to IndexedDB', async () => {
    const h = harness({ syncAccessHandles: false });
    expect(await chooseDataDir('galiot', h.env)).toMatchObject({ backend: 'idb', source: 'fresh' });
    expect(h.created).toEqual(['idb://galiot']);
  });

  test('without OPFS the marker lives in the small IndexedDB store', async () => {
    const h = harness({ opfs: false });
    expect(await chooseDataDir('galiot', h.env)).toMatchObject({ backend: 'idb', source: 'fresh' });
    expect(h.created).toEqual(['idb://galiot']);
    expect(JSON.parse(h.idbMarker.text ?? '{}')).toEqual({ version: 1, databases: { galiot: 'idb' } });

    h.created.length = 0;
    expect(await chooseDataDir('galiot', h.env)).toMatchObject({ backend: 'idb', source: 'marker' });
  });

  test('an IndexedDB database that fails to open is rethrown', async () => {
    const h = harness({ create: async () => { throw new Error('IndexedDB is unavailable'); } });
    h.idbNames.add(idbDatabaseName('galiot'));
    await expect(chooseDataDir('galiot', h.env)).rejects.toThrow('IndexedDB is unavailable');
    expect(h.created).toEqual(['idb://galiot']);
  });
});

describe('chooseDataDir where OPFS-AHP is not usable (WebKit)', () => {
  /** Safari's OPFS-AHP: `PGlite.create` never settles, so it must never be called. */
  const webKit = () => harness({
    syncAccessHandles: false,
    create: (dataDir) => (dataDir.startsWith('opfs-ahp://') ? new Promise<FakeDb>(() => {}) : Promise.resolve(new FakeDb(dataDir))),
  });

  test('a fresh location with an OPFS root goes to IndexedDB and never tries OPFS-AHP', async () => {
    const h = webKit();
    expect(await chooseDataDir('galiot', h.env)).toMatchObject({ backend: 'idb', dataDir: 'idb://galiot', source: 'fresh' });
    expect(h.created).toEqual(['idb://galiot']);
    expect(h.root.dirs.has('galiot')).toBe(false);
    expect(opfsMarker(h)).toEqual({ galiot: 'idb' });
  });

  test('an OPFS-only directory whose initdb never finished is a fresh location, and is left on disk', async () => {
    const h = webKit();
    const dir = addOpfsDatabase(h.root, 'galiot', false);
    expect(await chooseDataDir('galiot', h.env)).toMatchObject({ backend: 'idb', dataDir: 'idb://galiot', source: 'fresh' });
    expect(h.created).toEqual(['idb://galiot']);
    expect(h.root.dirs.get('galiot')).toBe(dir);
    expect(h.logs.some((line) => /"galiot" never finished its setup/.test(line))).toBe(true);
  });

  test('an unfinished OPFS directory next to an IndexedDB database means IndexedDB', async () => {
    const h = webKit();
    addOpfsDatabase(h.root, 'galiot', false);
    h.idbNames.add(idbDatabaseName('galiot'));
    expect(await chooseDataDir('galiot', h.env)).toMatchObject({ backend: 'idb', dataDir: 'idb://galiot', source: 'existing' });
    expect(h.created).toEqual(['idb://galiot']);
    expect(opfsMarker(h)).toEqual({ galiot: 'idb' });
  });

  test('a finished OPFS database is still reused, never hidden', async () => {
    const h = harness({ syncAccessHandles: false });
    addOpfsDatabase(h.root, 'galiot');
    expect(await chooseDataDir('galiot', h.env)).toMatchObject({ backend: 'opfs', dataDir: 'opfs-ahp://galiot', source: 'existing' });
    expect(h.created).toEqual(['opfs-ahp://galiot']);
  });

  test('an OPFS directory whose state file cannot be read still counts as an existing database', async () => {
    const h = harness({ syncAccessHandles: false });
    const dir = addOpfsDatabase(h.root, 'galiot', false);
    dir.files.get('state.txt')!.getFile = async () => { throw new DOMException('Locked', 'NoModificationAllowedError'); };
    expect(await chooseDataDir('galiot', h.env)).toMatchObject({ backend: 'opfs', source: 'existing' });
    expect(h.created).toEqual(['opfs-ahp://galiot']);
  });
});

describe('chooseDataDir on Safari older than 15.2 (no OPFS, IndexedDB only)', () => {
  /** Pre-15.2 WebKit: no `navigator.storage.getDirectory` and no sync access handles. */
  const preOpfsSafari = () => harness({ opfs: false, syncAccessHandles: false });

  test('a fresh location starts on IndexedDB and records the choice in the IndexedDB marker store', async () => {
    const h = preOpfsSafari();
    expect(await chooseDataDir('galiot-pg19', h.env)).toMatchObject({
      backend: 'idb', dataDir: 'idb://galiot-pg19', source: 'fresh',
    });
    expect(h.created).toEqual(['idb://galiot-pg19']);
    expect(JSON.parse(h.idbMarker.text ?? '{}')).toEqual({ version: 1, databases: { 'galiot-pg19': 'idb' } });
  });

  test('reuses an existing IndexedDB database from an earlier build instead of replacing it', async () => {
    const h = preOpfsSafari();
    // v0.6.3 wrote its database here where OPFS was absent (Safari 15.0 and 15.1).
    h.idbNames.add(idbDatabaseName('galiot'));
    expect(await chooseDataDir('galiot', h.env)).toMatchObject({
      backend: 'idb', dataDir: 'idb://galiot', source: 'existing',
    });
    expect(h.created).toEqual(['idb://galiot']);
    expect(JSON.parse(h.idbMarker.text ?? '{}')).toEqual({ version: 1, databases: { galiot: 'idb' } });
  });

  test('the old database name does not count as the new database', async () => {
    const h = preOpfsSafari();
    h.idbNames.add(idbDatabaseName('galiot'));
    // The new PostgreSQL 19 location is fresh, so `galiot` can be migrated into it.
    expect(await chooseDataDir('galiot-pg19', h.env)).toMatchObject({
      backend: 'idb', dataDir: 'idb://galiot-pg19', source: 'fresh',
    });
    expect(await existingDatabase('galiot', h.env)).toBe('idb');
  });

  test('an existing IndexedDB database that fails to open is rethrown, never treated as fresh', async () => {
    const h = harness({
      opfs: false,
      syncAccessHandles: false,
      create: async () => { throw new Error('IndexedDB is unavailable'); },
    });
    h.idbNames.add(idbDatabaseName('galiot'));
    await expect(chooseDataDir('galiot', h.env)).rejects.toThrow('IndexedDB is unavailable');
    expect(h.created).toEqual(['idb://galiot']);
    expect(h.idbMarker.text).toBeNull();
  });
});

describe('chooseDataDir with an unfinished OPFS directory where OPFS-AHP works', () => {
  test('tries OPFS-AHP again in that directory as a fresh location', async () => {
    const h = harness({
      create: async (dataDir, harnessRef) => {
        if (dataDir.startsWith('opfs-ahp://')) addOpfsDatabase(harnessRef.root, 'galiot');
        return new FakeDb(dataDir);
      },
    });
    addOpfsDatabase(h.root, 'galiot', false);
    expect(await chooseDataDir('galiot', h.env)).toMatchObject({ backend: 'opfs', dataDir: 'opfs-ahp://galiot', source: 'fresh' });
    expect(h.created).toEqual(['opfs-ahp://galiot']);
  });
});

describe('a fresh-location OPFS-AHP attempt that never settles', () => {
  beforeEach(() => resetOpfsAhpHang());

  /** An engine whose OPFS-AHP attempt stays pending, like Safari's handle pool. */
  const hanging = () => harness({
    opfsAttemptDeadlineMs: 5,
    create: (dataDir) => (dataDir.startsWith('opfs-ahp://')
      ? new Promise<FakeDb>(() => {})
      : Promise.resolve(new FakeDb(dataDir))),
  });

  test('throws OpfsAhpHangError instead of opening IndexedDB on top of it', async () => {
    const h = hanging();
    await expect(chooseDataDir('galiot', h.env)).rejects.toBeInstanceOf(OpfsAhpHangError);
    // Nothing was tried after it and nothing was recorded: the abandoned
    // attempt may still be writing, so the caller must close the worker first.
    expect(h.created).toEqual(['opfs-ahp://galiot']);
    expect(h.logs.some((line) => /did not settle for "galiot"/.test(line))).toBe(true);
    expect(opfsMarker(h)).toBeNull();
  });

  test('leaves a directory the attempt may still be writing alone', async () => {
    const h = harness({
      opfsAttemptDeadlineMs: 5,
      create: (dataDir, harnessRef) => {
        if (!dataDir.startsWith('opfs-ahp://')) return Promise.resolve(new FakeDb(dataDir));
        addOpfsDatabase(harnessRef.root, 'galiot', false);
        return new Promise<FakeDb>(() => {});
      },
    });
    await expect(chooseDataDir('galiot', h.env)).rejects.toBeInstanceOf(OpfsAhpHangError);
    expect(h.root.dirs.has('galiot')).toBe(true);
  });

  test('makes every later fresh location skip OPFS-AHP in this tab', async () => {
    const h = hanging();
    await expect(chooseDataDir('galiot', h.env)).rejects.toBeInstanceOf(OpfsAhpHangError);
    h.created.length = 0;
    expect(await chooseDataDir('another', h.env)).toMatchObject({ backend: 'idb', source: 'fresh' });
    // No second attempt, so no second 12 s wait.
    expect(h.created).toEqual(['idb://another']);
    expect(h.logs.some((line) => /OPFS-AHP hung earlier in this tab/.test(line))).toBe(true);
  });

  test('does not affect an existing or recorded OPFS database', async () => {
    const h = hanging();
    await expect(chooseDataDir('galiot', h.env)).rejects.toBeInstanceOf(OpfsAhpHangError);

    // A recorded choice is opened with no deadline.
    await recordStorageBackend('galiot', 'idb', h.env);
    expect(await chooseDataDir('galiot', h.env)).toMatchObject({ backend: 'idb', source: 'marker' });
    expect(h.created).toEqual(['opfs-ahp://galiot', 'idb://galiot']);

    // An existing finished OPFS database is still opened, with no deadline.
    const existing = harness({ create: async (dataDir) => new FakeDb(dataDir) });
    addOpfsDatabase(existing.root, 'galiot');
    expect(await chooseDataDir('galiot', existing.env)).toMatchObject({ backend: 'opfs', source: 'existing' });
  });

  test('is not reported for a rejected attempt, which still falls back', async () => {
    const h = harness({
      opfsAttemptDeadlineMs: 5,
      create: async (dataDir, harnessRef) => {
        if (!dataDir.startsWith('opfs-ahp://')) return new FakeDb(dataDir);
        addOpfsDatabase(harnessRef.root, 'galiot', false);
        throw new Error('Too many open sync access handles');
      },
    });
    expect(await chooseDataDir('galiot', h.env)).toMatchObject({ backend: 'idb', source: 'fresh' });
  });

  test('a deadline of Infinity waits out a slow but working OPFS-AHP open', async () => {
    const h = harness({
      opfsAttemptDeadlineMs: Infinity,
      create: async (dataDir, harnessRef) => {
        if (dataDir.startsWith('opfs-ahp://')) addOpfsDatabase(harnessRef.root, 'galiot');
        return new FakeDb(dataDir);
      },
    });
    expect(await chooseDataDir('galiot', h.env)).toMatchObject({ backend: 'opfs', source: 'fresh' });
  });
});

describe('OpfsAhpHangError', () => {
  test('names the deadline it reached', () => {
    expect(new OpfsAhpHangError(12_000).message).toContain('12 seconds');
    expect(new OpfsAhpHangError(12_000).name).toBe('OpfsAhpHangError');
  });
});

describe('recordStorageBackend', () => {
  beforeEach(() => resetOpfsAhpHang());

  test('records IndexedDB so the next load skips the OPFS attempt', async () => {
    const h = harness();
    await recordStorageBackend('galiot', 'idb', h.env);
    expect(opfsMarker(h)).toEqual({ galiot: 'idb' });
    h.created.length = 0;
    expect(await chooseDataDir('galiot', h.env)).toMatchObject({ backend: 'idb', source: 'marker' });
    expect(h.created).toEqual(['idb://galiot']);
  });

  test('keeps the choices already recorded for other names', async () => {
    const h = harness();
    await recordStorageBackend('one', 'opfs', h.env);
    h.root.files.get(STORAGE_MARKER_FILE)!.text = '{"version":1,"databases":{"one":"opfs"}}';
    await recordStorageBackend('two', 'idb', h.env);
    expect(opfsMarker(h)).toEqual({ one: 'opfs', two: 'idb' });
  });

  test('logs instead of throwing where no marker can be written', async () => {
    const logs: string[] = [];
    const env: StorageEnv<unknown> = {
      getOpfsRoot: async () => null,
      listIdbDatabases: null,
      idbMarker: null,
      syncAccessHandles: false,
      create: async () => ({}),
      log: (message) => logs.push(message),
    };
    await recordStorageBackend('galiot', 'idb', env);
    expect(logs.some((line) => /No place to record the storage marker/.test(line))).toBe(true);
  });
});

describe('the recovery note left after a hung OPFS-AHP attempt', () => {
  test('records IndexedDB in the marker and in the separate recovery key', async () => {
    const h = harness();
    await recordStorageRecovery('galiot', h.env);
    expect(opfsMarker(h)).toEqual({ galiot: 'idb' });
    expect(JSON.parse(h.idbRecovery.text ?? '{}')).toEqual({ backend: 'idb', reason: 'opfs-ahp-hang' });
    expect(await readStorageRecovery(h.env)).toEqual({ backend: 'idb', reason: 'opfs-ahp-hang' });
  });

  test('still lands the recovery key when the OPFS marker cannot be written', async () => {
    const h = harness();
    // What a held sync access handle looks like: no writable, no access handle.
    h.root.getFileHandle = async (name) => {
      if (name === STORAGE_MARKER_FILE) return new FakeFile();
      throw new DOMException('Missing', 'NotFoundError');
    };
    // What a held sync access handle looks like: neither writer works.
    const writable = FakeFile.prototype as { createWritable?: unknown };
    delete writable.createWritable;
    await recordStorageRecovery('galiot', h.env);
    expect(await readStorageRecovery(h.env)).toEqual({ backend: 'idb', reason: 'opfs-ahp-hang' });
    expect(h.logs.some((line) => /Could not record the storage choice/.test(line))).toBe(true);
  });

  test('is null before any hang, and for an unreadable note', async () => {
    const h = harness();
    expect(await readStorageRecovery(h.env)).toBeNull();
    h.idbRecovery.text = 'not json';
    expect(await readStorageRecovery(h.env)).toBeNull();
    h.idbRecovery.text = '{"backend":"opfs"}';
    expect(await readStorageRecovery(h.env)).toEqual({ backend: 'opfs', reason: 'opfs-ahp-hang' });
  });

  test('is null where the browser has no small IndexedDB store', async () => {
    const h = harness({ opfs: false });
    const env = { ...h.env, idbMarker: null };
    expect(await readStorageRecovery(env)).toBeNull();
    await recordStorageRecovery('galiot', env);
    expect(await readStorageRecovery(env)).toBeNull();
  });
});

describe('opfsAhpUnsupportedEngine', () => {
  test('is true for every WebKit browser, Safari and all iOS browsers', () => {
    for (const ua of [
      'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/27.2 Safari/605.1.15',
      'Mozilla/5.0 (iPhone; CPU iPhone OS 18_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.5 Mobile/15E148 Safari/604.1',
      'Mozilla/5.0 (iPhone; CPU iPhone OS 18_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/138.0.7204.156 Mobile/15E148 Safari/604.1',
      'Mozilla/5.0 (iPhone; CPU iPhone OS 18_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) FxiOS/141.0 Mobile/15E148 Safari/605.1.15',
      'Mozilla/5.0 (iPhone; CPU iPhone OS 18_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 EdgiOS/138.3351.83 Mobile/15E148 Safari/605.1.15',
    ]) {
      expect(opfsAhpUnsupportedEngine(ua)).toBe(true);
    }
  });

  test('is false for Chromium-based browsers and Firefox outside iOS', () => {
    for (const ua of [
      'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Safari/537.36',
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Safari/537.36 Edg/158.0.0.0',
      'Mozilla/5.0 (Macintosh; Intel Mac OS X 10.15; rv:146.0) Gecko/20100101 Firefox/146.0',
      'Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Mobile Safari/537.36',
    ]) {
      expect(opfsAhpUnsupportedEngine(ua)).toBe(false);
    }
  });
});

describe('deleteIdbDatabase', () => {
  /** An IndexedDB factory whose deletion ends with `event`. */
  function factory(event: 'success' | 'error' | 'blocked', error: DOMException | null = null) {
    const names: string[] = [];
    return {
      names,
      deleteDatabase(name: string) {
        names.push(name);
        const request = { error, onsuccess: null, onerror: null, onblocked: null } as Record<string, unknown>;
        queueMicrotask(() => (request[`on${event}`] as (() => void) | null)?.());
        return request as unknown as IDBOpenDBRequest;
      },
    };
  }

  test('resolves once the database is gone', async () => {
    const idb = factory('success');
    await deleteIdbDatabase(idb, '/pglite/galiot');
    expect(idb.names).toEqual(['/pglite/galiot']);
  });

  test('rejects instead of waiting while another tab keeps the database open', async () => {
    await expect(deleteIdbDatabase(factory('blocked'), '/pglite/galiot')).rejects.toThrow(/still open in another tab/);
  });

  test('rejects with the browser error', async () => {
    await expect(deleteIdbDatabase(factory('error', new DOMException('Refused', 'UnknownError')), 'x')).rejects.toThrow('Refused');
  });
});

describe('idbLastWrite', () => {
  /** A factory that opens a database: absent, or with `newest` as its newest `timestamp` key. */
  function factory(found: { newest?: unknown } | 'absent' | 'other layout') {
    const calls: string[] = [];
    const fire = (request: Record<string, unknown>, event: string) => (request[event] as (() => void) | null)?.();
    return {
      calls,
      open() {
        const request: Record<string, unknown> = {
          error: null,
          transaction: { abort: () => { calls.push('abort'); } },
          result: {
            close: () => { calls.push('close'); },
            transaction: () => {
              if (found === 'other layout') throw new DOMException('No such store', 'NotFoundError');
              const cursor: Record<string, unknown> = {
                result: typeof found === 'object' && 'newest' in found ? { key: found.newest } : null,
              };
              queueMicrotask(() => fire(cursor, 'onsuccess'));
              return { objectStore: () => ({ index: () => ({ openKeyCursor: () => cursor }) }) };
            },
          },
        };
        queueMicrotask(() => {
          if (found === 'absent') fire(request, 'onupgradeneeded');
          fire(request, found === 'absent' ? 'onerror' : 'onsuccess');
        });
        return request as unknown as IDBOpenDBRequest;
      },
    };
  }

  test('reads the newest file time and closes the database', async () => {
    const idb = factory({ newest: new Date(1_796_428_800_000) });
    expect(await idbLastWrite(idb, '/pglite/galiot')).toBe(1_796_428_800_000);
    expect(idb.calls).toEqual(['close']);
  });

  test('does not create a database that is not there', async () => {
    const idb = factory('absent');
    expect(await idbLastWrite(idb, '/pglite/galiot')).toBe('missing');
    expect(idb.calls).toEqual(['abort']);
  });

  test('is unknown for an empty or unexpected database', async () => {
    expect(await idbLastWrite(factory({}), 'x')).toBeNull();
    expect(await idbLastWrite(factory({ newest: 5 }), 'x')).toBeNull();
    expect(await idbLastWrite(factory('other layout'), 'x')).toBeNull();
  });
});
