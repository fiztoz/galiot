import { afterAll, beforeAll, expect, spyOn, test } from 'bun:test';
import { PGlite } from '@electric-sql/pglite';
import { pg_trgm } from '@electric-sql/pglite/contrib/pg_trgm';
import { LeaderChangedError } from '@electric-sql/pglite/worker';
import type { AppDB, ConnectionRow } from '../db/client';
import { runMigrations } from '../db/migrations';
import * as repository from '../vault/repository';
import { vaultService } from '../vault/vaultService';
import { PartialEnqueueError, transferManager } from './manager';
import type { TransferEvent, TransferWorkerEvent } from './protocol';

const profileId = '11111111-1111-4111-8111-111111111111';
let db: PGlite;
let profile: ConnectionRow;

beforeAll(async () => {
  db = await PGlite.create(undefined, { extensions: { pg_trgm } });
  await runMigrations(db);
  profile = (await db.query<ConnectionRow>(
    `INSERT INTO profiles (id, name, protocol, endpoint, region, bucket, encrypted_credentials)
     VALUES ($1, 'test', 's3', 'https://s3.example.com', 'us-east-1', 'test', '{"iv":"fixture","ciphertext":"sealed"}')
     RETURNING *`, [profileId],
  )).rows[0]!;
});

afterAll(async () => { await db?.close(); });

class TestWorker extends EventTarget {
  static current: TestWorker;
  jobs: unknown[] = [];
  constructor() { super(); TestWorker.current = this; }
  postMessage(command: { type: string; port?: MessagePort }) {
    command.port?.close();
    if (command.type === 'upload' || command.type === 'download') this.jobs.push(command);
  }
  terminate() {}
  emit(data: TransferWorkerEvent) { this.dispatchEvent(new MessageEvent('message', { data })); }
}

type Timing = 'before commit' | 'after commit';
type Operation = 'checkpoint' | 'readiness' | 'terminal' | 'enqueue';
const GRACE_MS = 30_000;
const deadlineKey = (id: string) => `galiot-staging-deadline-${id}`;

async function handoff(timing: Timing, operation: Operation, run: (test: {
  worker: TestWorker; observed: TransferEvent[]; released: Promise<void>;
  lockHeld: () => boolean; calls: () => number; downloads: () => string[];
  storage: Map<string, string>; advance: (ms: number) => void;
}) => Promise<void>, beforeRejection?: () => Promise<void>) {
  const globals = new Map<string, PropertyDescriptor | undefined>();
  function set(name: string, value: unknown) {
    globals.set(name, Object.getOwnPropertyDescriptor(globalThis, name));
    Object.defineProperty(globalThis, name, { configurable: true, value });
  }
  let calls = 0;
  let lockHeld = false;
  const storage = new Map<string, string>();
  const setTimer = globalThis.setTimeout;
  const handoffTimers = new Set<ReturnType<typeof setTimeout>>();
  let now = Date.now();
  const clock = spyOn(Date, 'now').mockImplementation(() => now);
  const released = Promise.withResolvers<void>();
  const browserDownloads: string[] = [];
  const observed: TransferEvent[] = [];
  const attach = spyOn(vaultService, 'attachTransferPort').mockImplementation(async port => { port.close(); });
  const unsubscribe = transferManager.subscribe(event => observed.push(event));
  // Inject uncertainty around actual committed SQL, not fake query results.
  async function interrupt<T>(execute: () => Promise<T>): Promise<T> {
    expect(lockHeld).toBe(true);
    if (++calls !== 1) return execute();
    if (timing === 'after commit') await execute();
    await beforeRejection?.();
    throw new LeaderChangedError();
  }
  try {
    set('Worker', TestWorker);
    set('BroadcastChannel', undefined);
    set('setTimeout', (...args: Parameters<typeof setTimeout>) => {
      const timer = setTimer(...args);
      if (args[1] === GRACE_MS) handoffTimers.add(timer);
      return timer;
    });
    set('navigator', { locks: {
      async request(name: string, options: unknown, callback?: (lock: { name: string }) => Promise<unknown>) {
        const run = callback ?? options as (lock: { name: string }) => Promise<unknown>;
        if (!name.startsWith('galiot-task-owner-')) return run({ name });
        lockHeld = true;
        try { return await run({ name }); }
        finally { lockHeld = false; released.resolve(); }
      },
    } });
    set('localStorage', {
      get length() { return storage.size; },
      key: (index: number) => [...storage.keys()][index] ?? null,
      setItem: (key: string, value: string) => storage.set(key, value),
      getItem: (key: string) => storage.get(key) ?? null,
      removeItem: (key: string) => storage.delete(key),
    });
    set('document', {
      body: { appendChild() {} },
      createElement: () => ({ download: '', click() { browserDownloads.push(this.download); }, remove() {} }),
    });
    await transferManager.init({
      query: (sql: string, params?: unknown[]) => {
        // Recovery's startup scan is not part of the simulated attempt.
        if (sql.startsWith('SELECT id FROM transfer_tasks WHERE status IN')) return Promise.resolve({ rows: [] });
        const query = () => db.query(sql, params);
        const terminal = sql.includes('error_message = $4, owner_id = NULL');
        const readiness = sql.includes("SET status = 'transferring', bytes_transferred = $2");
        const enqueue = sql.includes('INSERT INTO transfer_tasks');
        return (operation === 'terminal' && terminal || operation === 'readiness' && readiness || operation === 'enqueue' && enqueue)
          ? interrupt(query) : query();
      },
      transaction: (fn: Parameters<PGlite['transaction']>[0]) => {
        const transaction = () => db.transaction(fn);
        return operation === 'checkpoint' ? interrupt(transaction) : transaction();
      },
      exec: async () => [], onNotification: () => () => {}, onLeaderChange: () => () => {},
    } as unknown as AppDB);
    await run({ worker: TestWorker.current, observed, released: released.promise,
      lockHeld: () => lockHeld, calls: () => calls, downloads: () => browserDownloads,
      storage, advance: ms => { now += ms; } });
  } finally {
    now += GRACE_MS;
    try { await transferManager.withVaultDeletion(async () => {}); }
    finally {
      for (const timer of handoffTimers) clearTimeout(timer);
      clock.mockRestore();
      attach.mockRestore();
      unsubscribe();
      for (const [name, descriptor] of globals) {
        if (descriptor) Object.defineProperty(globalThis, name, descriptor);
        else Reflect.deleteProperty(globalThis, name);
      }
    }
  }
}

test('staging grace starts at click even after a 31s readiness retry', async () => {
  const pending = Promise.withResolvers<void>();
  const respond = Promise.withResolvers<void>();
  await handoff('after commit', 'readiness', async ({ worker, released, calls, downloads, storage, advance }) => {
    const taskId = await transferManager.enqueueDownload(profile, 'object', 3);
    worker.emit({ type: 'done', taskId, totalBytes: 3, stagedFile: new File(['abc'], 'object'), filename: 'object' });
    worker.emit({ type: 'settled', taskId });
    expect(await Promise.race([pending.promise.then(() => 'pending'), released.then(() => 'released')])).toBe('pending');
    try {
      expect((await db.query('SELECT status, bytes_transferred FROM transfer_tasks WHERE id = $1', [taskId])).rows[0])
        .toEqual({ status: 'transferring', bytes_transferred: 3 });
      expect(storage.size).toBe(0);
      expect(downloads()).toEqual([]);
      advance(31_000);
    } finally { respond.resolve(); }
    await released;
    expect(calls()).toBe(2);
    expect(downloads()).toEqual(['object']);
    expect(Number(storage.get(deadlineKey(taskId)))).toBe(Date.now() + GRACE_MS);
  }, async () => { pending.resolve(); await respond.promise; });
});

test('a rejected browser handoff leaves a retryable download, not a false completion', async () => {
  await handoff('after commit', 'terminal', async ({ worker, observed, released, downloads, storage }) => {
    const taskId = await transferManager.enqueueDownload(profile, 'object', 3);
    const doc = Object.getOwnPropertyDescriptor(globalThis, 'document')!;
    let armedDeadline: string | undefined;
    Object.defineProperty(globalThis, 'document', { configurable: true, value: {
      body: { appendChild() {} },
      createElement: () => ({ click() {
        armedDeadline = storage.get(deadlineKey(taskId));
        throw new Error('Browser refused');
      }, remove() {} }),
    } });
    const createUrl = spyOn(URL, 'createObjectURL');
    try {
      worker.emit({ type: 'done', taskId, totalBytes: 3, stagedFile: new File(['abc'], 'object') });
      worker.emit({ type: 'settled', taskId });
      await released;
      expect(createUrl).toHaveBeenCalledTimes(1);
      expect(downloads()).toEqual([]);
      expect(Number(armedDeadline)).toBe(Date.now() + GRACE_MS);
      expect(storage.size).toBe(0);
      expect(observed.map(event => event.type)).toEqual(['error']);
      expect((await db.query('SELECT status FROM transfer_tasks WHERE id = $1', [taskId])).rows[0]).toEqual({ status: 'failed' });
    } finally {
      createUrl.mockRestore();
      Object.defineProperty(globalThis, 'document', doc);
    }
  });
});

for (const failure of ['unavailable', 'quota'] as const) {
  test(`staged download does not complete when localStorage is ${failure}`, async () => {
    await handoff('before commit', 'terminal', async ({ worker, observed, released, downloads }) => {
      const taskId = await transferManager.enqueueDownload(profile, 'object', 3);
      const storage = Object.getOwnPropertyDescriptor(globalThis, 'localStorage')!;
      Object.defineProperty(globalThis, 'localStorage', { configurable: true, get() {
        if (failure === 'unavailable') throw new DOMException('Unavailable', 'SecurityError');
        return { setItem() { throw new DOMException('Full', 'QuotaExceededError'); } };
      } });
      try {
        worker.emit({ type: 'done', taskId, totalBytes: 3, stagedFile: new File(['abc'], 'object') });
        worker.emit({ type: 'settled', taskId });
        await released;
        expect(downloads()).toEqual([]);
        expect(observed[0]?.type).toBe('error');
        expect((await db.query('SELECT status FROM transfer_tasks WHERE id = $1', [taskId])).rows[0]).toEqual({ status: 'failed' });
      } finally { Object.defineProperty(globalThis, 'localStorage', storage); }
    });
  });
}

for (const timing of ['before commit', 'after commit'] as const) {
  test(`upload-created survives leader change ${timing} before persisting the next part`, async () => {
    await handoff(timing, 'checkpoint', async ({ worker, observed, released, calls }) => {
      const [taskId] = await transferManager.enqueueUploads(profile, '', [new File(['abc'], 'object')]);
      if (!taskId) throw new Error('Missing upload task');
      await db.query(`INSERT INTO transfer_parts (task_id, part_number, start_byte, end_byte, etag, status)
        VALUES ($1, 2, 2, 2, 'stale', 'completed')`, [taskId]);
      worker.emit({ type: 'upload-created', taskId, uploadId: 'upload', fingerprint: 'fingerprint', partSize: 2 });
      worker.emit({ type: 'part-complete', taskId, part: { partNumber: 1, startByte: 0, endByte: 1, eTag: 'new', size: 2 } });
      worker.emit({ type: 'paused', taskId, bytesTransferred: 2 });
      worker.emit({ type: 'settled', taskId });
      await released;
      expect(calls()).toBe(2);
      expect(worker.jobs).toHaveLength(1);
      expect(observed.map(event => event.type)).toEqual(['upload-created', 'part-complete', 'paused']);
      expect((await db.query('SELECT * FROM transfer_tasks WHERE id = $1', [taskId])).rows[0]).toMatchObject({
        status: 'paused', owner_id: null, upload_id: 'upload', upload_fingerprint: 'fingerprint', part_size: 2,
      });
      expect((await db.query('SELECT part_number, etag FROM transfer_parts WHERE task_id = $1', [taskId])).rows)
        .toEqual([{ part_number: 1, etag: 'new' }]);
    });
  });

  test(`upload enqueue retries a leader change ${timing} and leaves exactly one task row`, async () => {
    await handoff(timing, 'enqueue', async ({ worker, calls }) => {
      const ids = await transferManager.enqueueUploads(profile, 'retry/', [new File(['abc'], 'object')]);
      expect(ids).toHaveLength(1);
      expect(calls()).toBe(2);
      expect(worker.jobs).toHaveLength(1);
      const rows = (await db.query('SELECT status FROM transfer_tasks WHERE id = $1', [ids[0]])).rows;
      expect(rows).toEqual([{ status: 'queued' }]);
    });
  });

  test(`failed wipe leaves a staged task parked when it suppresses click during readiness ${timing}`, async () => {
    const pending = Promise.withResolvers<void>();
    const respond = Promise.withResolvers<void>();
    await handoff(timing, 'readiness', async ({ worker, observed, calls, downloads, lockHeld, storage, released }) => {
      const taskId = await transferManager.enqueueDownload(profile, 'object', 3);
      worker.emit({ type: 'done', taskId, totalBytes: 3, stagedFile: new File(['abc'], 'object') });
      worker.emit({ type: 'settled', taskId });
      // Race against release so a missing readiness write fails instead of hanging.
      expect(await Promise.race([pending.promise.then(() => 'pending'), released.then(() => 'released')])).toBe('pending');
      const wipe = transferManager.withVaultDeletion(async () => {
        expect(lockHeld()).toBe(false);
        throw new Error('wipe refused');
      });
      try { expect(lockHeld()).toBe(true); }
      finally { respond.resolve(); await expect(wipe).rejects.toThrow('wipe refused'); }
      expect(calls()).toBe(1);
      expect(observed).toEqual([]);
      expect(downloads()).toEqual([]);
      expect(storage.size).toBe(0);
      expect((await db.query('SELECT status, owner_id FROM transfer_tasks WHERE id = $1', [taskId])).rows[0])
        .toEqual({ status: 'paused', owner_id: null });
    }, async () => { pending.resolve(); await respond.promise; });
  });

  test(`wipe refuses during terminal uncertainty ${timing} without undoing an issued click`, async () => {
    const pending = Promise.withResolvers<void>();
    const respond = Promise.withResolvers<void>();
    await handoff(timing, 'terminal', async ({ worker, observed, calls, downloads, lockHeld, storage }) => {
      const taskId = await transferManager.enqueueDownload(profile, 'object', 3);
      const revoke = spyOn(URL, 'revokeObjectURL');
      worker.emit({ type: 'done', taskId, totalBytes: 3, stagedFile: new File(['abc'], 'object'), filename: 'object' });
      worker.emit({ type: 'settled', taskId });
      await pending.promise;
      const wipe = transferManager.withVaultDeletion(async () => { throw new Error('unexpected wipe'); });
      try {
        try {
          expect(lockHeld()).toBe(true);
          expect(downloads()).toEqual(['object']);
          expect(Number(storage.get(deadlineKey(taskId)))).toBe(Date.now() + GRACE_MS);
        } finally {
          respond.resolve();
          await expect(wipe).rejects.toThrow('still being handed off');
        }
        expect(revoke).not.toHaveBeenCalled();
      } finally { revoke.mockRestore(); }
      expect(calls()).toBe(2);
      expect(downloads()).toEqual(['object']);
      expect(observed).toEqual([]);
      expect((await db.query('SELECT status, owner_id FROM transfer_tasks WHERE id = $1', [taskId])).rows[0])
        .toEqual({ status: 'completed', owner_id: null });
    }, async () => { pending.resolve(); await respond.promise; });
  });

  for (const type of ['done', 'paused', 'canceled', 'error'] as const) {
    test(`${type} reconciles a leader change ${timing} with one terminal dispatch and notification`, async () => {
      await handoff(timing, 'terminal', async ({ worker, observed, released, calls, downloads, lockHeld }) => {
        const taskId = await transferManager.enqueueDownload(profile, 'object', 3);
        const states = {
          done: { status: 'completed', error_message: null, bytes_transferred: 3 },
          paused: { status: 'paused', error_message: null, bytes_transferred: 2 },
          canceled: { status: 'failed', error_message: 'Canceled by user', bytes_transferred: 0 },
          error: { status: 'failed', error_message: 'write failed', bytes_transferred: 0 },
        };
        const events = {
          done: { type: 'done', taskId, totalBytes: 3, stagedFile: new File(['abc'], 'object'), filename: 'object' },
          paused: { type: 'paused', taskId, bytesTransferred: 2 },
          canceled: { type: 'canceled', taskId },
          error: { type: 'error', taskId, message: 'write failed' },
        } as const;
        const unsubscribe = transferManager.subscribe(() => expect(lockHeld()).toBe(true));
        try {
          worker.emit(events[type]);
          worker.emit({ type: 'settled', taskId });
          if (type === 'done' && timing === 'after commit') worker.emit({ type: 'settled', taskId });
          await released;
          expect(calls()).toBe(2);
          expect(worker.jobs).toHaveLength(1);
          expect(observed).toEqual([events[type]]);
          expect(downloads()).toEqual(type === 'done' ? ['object'] : []);
          expect((await db.query('SELECT * FROM transfer_tasks WHERE id = $1', [taskId])).rows[0])
            .toMatchObject({ ...states[type], owner_id: null, speed_bytes_sec: 0 });
        } finally { unsubscribe(); }
      });
    });
  }
}

test('a non-retryable failure on file 3 of 5 reports the two uploads already queued', async () => {
  await handoff('before commit', 'terminal', async ({ worker }) => {
    const files = Array.from({ length: 5 }, (_, i) => new File(['abc'], `partial-${i}`));
    Object.defineProperty(files[2]!, 'size', { get() { throw new Error('unreadable file'); } });
    const failure = await transferManager.enqueueUploads(profile, 'partial/', files).then(
      () => { throw new Error('Expected enqueueUploads to reject'); }, error => error);
    expect(failure).toBeInstanceOf(PartialEnqueueError);
    const partial = failure as PartialEnqueueError;
    expect(partial.queued).toHaveLength(2);
    expect(partial.total).toBe(5);
    expect(partial.message).toBe('unreadable file');
    expect(worker.jobs).toHaveLength(2);
    const rows = (await db.query<{ id: string }>(
      `SELECT id FROM transfer_tasks WHERE remote_key LIKE 'partial/%' ORDER BY remote_key`)).rows;
    expect(rows.map(row => row.id)).toEqual(partial.queued);
  });
});

test('a batch of downloads reads the sealed credentials once and shares one target identity', async () => {
  await handoff('before commit', 'terminal', async ({ worker }) => {
    const sealed = spyOn(repository, 'getSealedCredentials');
    try {
      const result = await transferManager.enqueueDownloads(profile, [
        { key: 'batch-ok/a', size: 1, localPath: 'a' },
        { key: 'batch-ok/b', size: 2, localPath: 'b' },
        { key: 'batch-ok/c', size: null, localPath: 'c' },
      ]);
      expect(sealed).toHaveBeenCalledTimes(1);
      expect(result.failed).toEqual([]);
      expect(result.queued).toHaveLength(3);
      expect(worker.jobs).toHaveLength(3);
      const rows = (await db.query<{ id: string; target_identity: string; status: string; direction: string }>(
        `SELECT id, target_identity, status, direction FROM transfer_tasks WHERE remote_key LIKE 'batch-ok/%' ORDER BY remote_key`)).rows;
      expect(rows.map(row => row.id)).toEqual(result.queued);
      expect(new Set(rows.map(row => row.target_identity)).size).toBe(1);
      expect(rows[0]!.target_identity).toBeTruthy();
      expect(rows.every(row => row.status === 'queued' && row.direction === 'download')).toBe(true);
    } finally { sealed.mockRestore(); }
  });
});

test('a download that fails authorization lands in failed and does not stop the rest of the batch', async () => {
  await handoff('before commit', 'terminal', async ({ worker }) => {
    const replacement = 'https://replacement.example.com';
    const original = profile.endpoint;
    try {
      const result = await transferManager.enqueueDownloads(profile, [
        { key: 'batch-auth/a', size: 1 }, { key: 'batch-auth/b', size: 1 }, { key: 'batch-auth/c', size: 1 },
      ], { beforeEach: async item => {
        // Edit the connection under the second task only: its stored identity no longer matches the live profile.
        await db.query('UPDATE profiles SET endpoint = $2 WHERE id = $1',
          [profile.id, item.key === 'batch-auth/b' ? replacement : original]);
      } });
      expect(result.queued).toHaveLength(2);
      expect(result.failed).toEqual([{ key: 'batch-auth/b', error: expect.stringContaining('cannot be verified') }]);
      expect(worker.jobs).toHaveLength(2);
      const statuses = (await db.query<{ remote_key: string; status: string }>(
        `SELECT remote_key, status FROM transfer_tasks WHERE remote_key LIKE 'batch-auth/%' ORDER BY remote_key`)).rows;
      expect(statuses).toEqual([
        { remote_key: 'batch-auth/a', status: 'queued' },
        { remote_key: 'batch-auth/b', status: 'failed' },
        { remote_key: 'batch-auth/c', status: 'queued' },
      ]);
    } finally { await db.query('UPDATE profiles SET endpoint = $2 WHERE id = $1', [profile.id, original]); }
  });
});

test('a batch stops at the first item whose pre-check throws and reports the rest as failed', async () => {
  await handoff('before commit', 'terminal', async ({ worker }) => {
    const result = await transferManager.enqueueDownloads(profile, [
      { key: 'batch-stop/a', size: 1 }, { key: 'batch-stop/b', size: 1 }, { key: 'batch-stop/c', size: 1 },
    ], { beforeEach: async item => { if (item.key !== 'batch-stop/a') throw new Error('This connection changed.'); } });
    expect(result.queued).toHaveLength(1);
    expect(result.failed).toEqual([
      { key: 'batch-stop/b', error: 'This connection changed.' },
      { key: 'batch-stop/c', error: 'This connection changed.' },
    ]);
    expect(worker.jobs).toHaveLength(1);
    expect((await db.query(`SELECT 1 FROM transfer_tasks WHERE remote_key LIKE 'batch-stop/%'`)).rows).toHaveLength(1);
  });
});

test('deleting a connection queues staging cleanup for its downloads', async () => {
  const paused = '22222222-2222-4222-8222-222222222221';
  const completed = '22222222-2222-4222-8222-222222222222';
  const upload = '22222222-2222-4222-8222-222222222223';
  await handoff('before commit', 'terminal', async () => {
    const removed: string[] = [];
    Object.defineProperty(globalThis.navigator, 'storage', { configurable: true, value: {
      getDirectory: async () => ({ getDirectoryHandle: async () => ({
        removeEntry: async (name: string) => { removed.push(name); },
      }) }),
    } });
    for (const [id, direction, status] of [[paused, 'download', 'paused'], [completed, 'download', 'completed'], [upload, 'upload', 'paused']]) {
      await db.query(
        `INSERT INTO transfer_tasks (id, profile_id, direction, remote_key, file_size, status)
         VALUES ($1, $2, $3, $4, 3, $5)`, [id, profileId, direction, `cleanup/${id}`, status]);
    }
    try {
      await transferManager.discardProfileDownloads(db as unknown as AppDB, profileId);
      await new Promise(resolve => setTimeout(resolve, 20));
      // Earlier tests' delayed cleanups may also land here; only these ids matter.
      expect(removed.filter(name => name.includes('22222222-2222-4222-8222-22222222222')).sort()).toEqual([
        `download-${paused}`, `download-${completed}`, `task-${paused}`, `task-${completed}`,
      ]);
    } finally {
      Reflect.deleteProperty(globalThis.navigator, 'storage'); // the harness's vault wipe must not touch the fake tree
      await db.query(`DELETE FROM transfer_tasks WHERE remote_key LIKE 'cleanup/%'`);
    }
  });
});
