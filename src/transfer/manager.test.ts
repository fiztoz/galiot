import { afterAll, beforeAll, expect, spyOn, test } from 'bun:test';
import { PGlite } from '@electric-sql/pglite';
import { pg_trgm } from '@electric-sql/pglite/contrib/pg_trgm';
import { LeaderChangedError } from '@electric-sql/pglite/worker';
import type { AppDB, ConnectionRow } from '../db/client';
import { runMigrations } from '../db/migrations';
import { vaultService } from '../vault/vaultService';
import { transferManager } from './manager';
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
type Operation = 'checkpoint' | 'terminal';

async function handoff(timing: Timing, operation: Operation, run: (test: {
  worker: TestWorker; observed: TransferEvent[]; released: Promise<void>;
  lockHeld: () => boolean; calls: () => number; downloads: () => string[];
}) => Promise<void>, beforeRejection?: () => Promise<void>) {
  const globals = new Map<string, PropertyDescriptor | undefined>();
  function set(name: string, value: unknown) {
    globals.set(name, Object.getOwnPropertyDescriptor(globalThis, name));
    Object.defineProperty(globalThis, name, { configurable: true, value });
  }
  let calls = 0;
  let lockHeld = false;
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
    set('navigator', { locks: {
      async request(name: string, options: unknown, callback?: (lock: { name: string }) => Promise<unknown>) {
        const run = callback ?? options as (lock: { name: string }) => Promise<unknown>;
        if (!name.startsWith('galiot-task-owner-')) return run({ name });
        lockHeld = true;
        try { return await run({ name }); }
        finally { lockHeld = false; released.resolve(); }
      },
    } });
    set('localStorage', { setItem() {}, getItem: () => null, removeItem() {} });
    set('document', {
      body: { appendChild() {} },
      createElement: () => ({ download: '', click() { browserDownloads.push(this.download); }, remove() {} }),
    });
    await transferManager.init({
      query: (sql: string, params?: unknown[]) => {
        // Recovery's startup scan is not part of the simulated attempt.
        if (sql.startsWith('SELECT id FROM transfer_tasks WHERE status IN')) return Promise.resolve({ rows: [] });
        const query = () => db.query(sql, params);
        return operation === 'terminal' && sql.includes('owner_id = NULL, updated_at') ? interrupt(query) : query();
      },
      transaction: (fn: Parameters<PGlite['transaction']>[0]) => {
        const transaction = () => db.transaction(fn);
        return operation === 'checkpoint' ? interrupt(transaction) : transaction();
      },
      exec: async () => [], onNotification: () => () => {}, onLeaderChange: () => () => {},
    } as unknown as AppDB);
    await run({ worker: TestWorker.current, observed, released: released.promise,
      lockHeld: () => lockHeld, calls: () => calls, downloads: () => browserDownloads });
  } finally {
    try { await transferManager.withVaultDeletion(async () => {}); }
    finally {
      attach.mockRestore();
      unsubscribe();
      for (const [name, descriptor] of globals) {
        if (descriptor) Object.defineProperty(globalThis, name, descriptor);
        else Reflect.deleteProperty(globalThis, name);
      }
    }
  }
}

test('a rejected browser handoff leaves a retryable download, not a false completion', async () => {
  await handoff('after commit', 'terminal', async ({ worker, observed, released, downloads }) => {
    const taskId = await transferManager.enqueueDownload(profile, 'object', 3);
    const createUrl = spyOn(URL, 'createObjectURL').mockImplementation(() => { throw new Error('Browser refused'); });
    try {
      worker.emit({ type: 'done', taskId, totalBytes: 3, stagedFile: new File(['abc'], 'object') });
      worker.emit({ type: 'settled', taskId });
      await released;
      expect(createUrl).toHaveBeenCalledTimes(1);
      expect(downloads()).toEqual([]);
      expect(observed.map(event => event.type)).toEqual(['error']);
      expect((await db.query('SELECT status FROM transfer_tasks WHERE id = $1', [taskId])).rows[0]).toEqual({ status: 'failed' });
    } finally { createUrl.mockRestore(); }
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

  test(`wipe suppresses a staged handoff with an in-flight write ${timing}`, async () => {
    const pending = Promise.withResolvers<void>();
    const respond = Promise.withResolvers<void>();
    await handoff(timing, 'terminal', async ({ worker, observed, calls, downloads, lockHeld }) => {
      const taskId = await transferManager.enqueueDownload(profile, 'object', 3);
      worker.emit({ type: 'done', taskId, totalBytes: 3, stagedFile: new File(['abc'], 'object') });
      worker.emit({ type: 'settled', taskId });
      await pending.promise;
      const wipe = transferManager.withVaultDeletion(async () => {
        expect(lockHeld()).toBe(false);
        await db.query('DELETE FROM transfer_tasks WHERE id = $1', [taskId]);
      });
      try { expect(lockHeld()).toBe(true); }
      finally { respond.resolve(); await wipe; }
      expect(calls()).toBe(1);
      expect(worker.jobs).toHaveLength(1);
      expect(observed).toEqual([]);
      expect(downloads()).toEqual([]);
      expect((await db.query('SELECT id FROM transfer_tasks WHERE id = $1', [taskId])).rows).toEqual([]);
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
