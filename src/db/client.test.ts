import { describe, expect, test } from 'bun:test';
import { PGlite } from '@electric-sql/pglite';
import { pg_trgm } from '@electric-sql/pglite/contrib/pg_trgm';
import { runMigrations, SCHEMA_VERSION } from './migrations';
import {
  assertSchemaVersion, BuildMismatchError, DB_ELECTION_ID, isStorageConflictError, MIGRATION_DEADLINE_MS,
  MIN_SERVER_VERSION_NUM, READY_DEADLINE_MS, RETRY_REPLY_MS, retryDatabaseUpgrade, schemaVersionMatches, watchDatabaseStartup,
} from './client';
import { LegacyMigrationError } from './legacyMigration';

describe('schema handshake', () => {
  test('matches only the exact version this build writes', () => {
    expect(schemaVersionMatches(String(SCHEMA_VERSION))).toBe(true);
    expect(schemaVersionMatches(String(SCHEMA_VERSION - 1))).toBe(false);
    expect(schemaVersionMatches(String(SCHEMA_VERSION + 1))).toBe(false);
    expect(schemaVersionMatches(null)).toBe(false);
    expect(schemaVersionMatches(undefined)).toBe(false);
    expect(schemaVersionMatches('not a number')).toBe(false);
  });

  test('reads the stored version after migrations and reports older, newer and missing rows', async () => {
    const db = await PGlite.create(undefined, { extensions: { pg_trgm } });
    try {
      await runMigrations(db);
      await expect(assertSchemaVersion(db)).resolves.toBeUndefined();

      await db.exec(`UPDATE _meta SET value = '${SCHEMA_VERSION - 1}' WHERE key = 'schema_version'`);
      await expect(assertSchemaVersion(db)).rejects.toMatchObject({ name: 'BuildMismatchError', stored: String(SCHEMA_VERSION - 1) });

      await db.exec(`UPDATE _meta SET value = '${SCHEMA_VERSION + 1}' WHERE key = 'schema_version'`);
      await expect(assertSchemaVersion(db)).rejects.toBeInstanceOf(BuildMismatchError);

      await db.exec(`DELETE FROM _meta WHERE key = 'schema_version'`);
      await expect(assertSchemaVersion(db)).rejects.toMatchObject({ stored: null });
    } finally {
      await db.close();
    }
  });
});

describe('shared database leader', () => {
  test('uses one election id that does not depend on the bundled worker URL', () => {
    expect(DB_ELECTION_ID).toBe('galiot-db');
  });

  test('recognises an OPFS access-handle conflict but not other failures', () => {
    const conflict = new Error('Failed to execute createSyncAccessHandle');
    conflict.name = 'NoModificationAllowedError';
    expect(isStorageConflictError(conflict)).toBe(true);
    expect(isStorageConflictError(new Error('Another access handle is open for this file'))).toBe(true);
    expect(isStorageConflictError(new Error('The database worker did not become ready within 30 seconds.'))).toBe(false);
    expect(isStorageConflictError('QuotaExceededError')).toBe(false);
  });

  test('recognises the conflict in a failed migration detail', () => {
    const failure = new LegacyMigrationError(
      'The old local database could not be opened.',
      'NoModificationAllowedError: Access handle is already open',
    );
    expect(isStorageConflictError(failure.detail)).toBe(true);
    expect(isStorageConflictError(new LegacyMigrationError('Copying failed.', 'Error: disk full').detail)).toBe(false);
  });
});

describe('engine guard', () => {
  test('a leader on the PostgreSQL 18 engine is a build mismatch even at the same schema version', async () => {
    const { PGlite: LegacyPGlite } = await import('pglite-legacy');
    const { pg_trgm: legacyTrgm } = await import('pglite-legacy/contrib/pg_trgm');
    const legacy = await LegacyPGlite.create(undefined, { extensions: { pg_trgm: legacyTrgm } });
    try {
      await runMigrations(legacy as unknown as PGlite);
      const { rows } = await legacy.query<{ value: string }>("SELECT value FROM _meta WHERE key = 'schema_version'");
      expect(rows[0]?.value).toBe(String(SCHEMA_VERSION));
      const error = await assertSchemaVersion(legacy).then(() => null, (err: unknown) => err);
      expect(error).toBeInstanceOf(BuildMismatchError);
      expect((error as BuildMismatchError).serverVersion).toBeLessThan(MIN_SERVER_VERSION_NUM);
      expect((error as BuildMismatchError).message).toContain('PostgreSQL 18');
    } finally {
      await legacy.close();
    }
  }, 60_000);

  test('checks the engine before the schema version, and an unreadable engine number fails closed', async () => {
    const leader = (row: Record<string, unknown>) =>
      ({ query: async () => ({ rows: [row] }) }) as unknown as Parameters<typeof assertSchemaVersion>[0];
    await expect(assertSchemaVersion(leader({ value: String(SCHEMA_VERSION), server_version_num: '180007' })))
      .rejects.toMatchObject({ name: 'BuildMismatchError', serverVersion: 180007 });
    await expect(assertSchemaVersion(leader({ value: String(SCHEMA_VERSION), server_version_num: 'nope' })))
      .rejects.toMatchObject({ name: 'BuildMismatchError', serverVersion: 0 });
    await expect(assertSchemaVersion(leader({ value: String(SCHEMA_VERSION), server_version_num: '190000' })))
      .resolves.toBeUndefined();
    await expect(assertSchemaVersion(leader({ value: '10', server_version_num: '190000' })))
      .rejects.toMatchObject({ name: 'BuildMismatchError', stored: '10', serverVersion: null });
  });
});

/** A clock whose timers run only when the test advances it. */
function manualClock() {
  let now = 0;
  let nextId = 1;
  const timers = new Map<number, { at: number; callback: () => void }>();
  return {
    setTimeout: (callback: () => void, ms: number) => {
      const id = nextId++;
      timers.set(id, { at: now + ms, callback });
      return id;
    },
    clearTimeout: (handle: unknown) => { timers.delete(handle as number); },
    advance(ms: number) {
      now += ms;
      for (const [id, timer] of [...timers].sort((a, b) => a[1].at - b[1].at)) {
        if (timer.at <= now && timers.has(id)) {
          timers.delete(id);
          timer.callback();
        }
      }
    },
    get pending() { return timers.size; },
  };
}

/** Stands in for `BroadcastChannel('galiot-db-upgrade')`. */
function fakeChannel() {
  const listeners = new Set<(event: { data: unknown }) => void>();
  const posted: unknown[] = [];
  return {
    posted,
    get listenerCount() { return listeners.size; },
    postMessage: (message: unknown) => { posted.push(message); },
    addEventListener: (_type: 'message', listener: (event: { data: unknown }) => void) => { listeners.add(listener); },
    removeEventListener: (_type: 'message', listener: (event: { data: unknown }) => void) => { listeners.delete(listener); },
    deliver: (data: unknown) => { for (const listener of [...listeners]) listener({ data }); },
  };
}

/** The rejection, or 'pending' while the promise has not settled. */
async function settled(promise: Promise<never>): Promise<unknown> {
  return Promise.race([
    promise.then(() => 'resolved', (err: unknown) => err),
    new Promise((resolve) => setTimeout(() => resolve('pending'), 0)),
  ]);
}

describe('startup deadline', () => {
  test('rejects after 30 seconds without a migration, after asking the leader for its phase', async () => {
    const clock = manualClock();
    const channel = fakeChannel();
    const watch = watchDatabaseStartup(channel, clock);
    expect(channel.posted).toEqual([{ request: 'status' }]);
    clock.advance(READY_DEADLINE_MS - 1);
    expect(await settled(watch.failure)).toBe('pending');
    clock.advance(1);
    expect(String(await settled(watch.failure))).toContain('did not become ready within 30 seconds');
    watch.dispose();
  });

  test('a migrating message suspends the 30 s deadline under a 5-minute ceiling', async () => {
    const clock = manualClock();
    const channel = fakeChannel();
    const watch = watchDatabaseStartup(channel, clock);
    clock.advance(10_000);
    channel.deliver({ phase: 'migrating' });
    clock.advance(READY_DEADLINE_MS * 3);
    expect(await settled(watch.failure)).toBe('pending');
    // A repeated progress message does not move the ceiling.
    channel.deliver({ phase: 'migrating' });
    clock.advance(MIGRATION_DEADLINE_MS - READY_DEADLINE_MS * 3 - 1);
    expect(await settled(watch.failure)).toBe('pending');
    clock.advance(1);
    expect(String(await settled(watch.failure))).toContain('did not finish within 5 minutes');
    watch.dispose();
  });

  test('done resumes the 30 s deadline', async () => {
    const clock = manualClock();
    const channel = fakeChannel();
    const watch = watchDatabaseStartup(channel, clock);
    channel.deliver({ phase: 'migrating' });
    clock.advance(2 * 60_000);
    channel.deliver({ phase: 'done' });
    clock.advance(READY_DEADLINE_MS - 1);
    expect(await settled(watch.failure)).toBe('pending');
    clock.advance(1);
    expect(String(await settled(watch.failure))).toContain('did not become ready within 30 seconds');
    watch.dispose();
  });

  test('failed rejects with LegacyMigrationError carrying the reason and detail', async () => {
    const clock = manualClock();
    const channel = fakeChannel();
    const watch = watchDatabaseStartup(channel, clock);
    channel.deliver({ phase: 'migrating' });
    channel.deliver({ phase: 'failed', reason: 'Copying into the new local database failed.', detail: 'Error: disk full' });
    const error = await settled(watch.failure);
    expect(error).toBeInstanceOf(LegacyMigrationError);
    expect(error).toMatchObject({ reason: 'Copying into the new local database failed.', detail: 'Error: disk full' });
    expect(clock.pending).toBe(0);
    watch.dispose();
  });

  test('ignores malformed messages and stops listening once disposed', async () => {
    const clock = manualClock();
    const channel = fakeChannel();
    const watch = watchDatabaseStartup(channel, clock);
    channel.deliver({ phase: 'failed' });
    channel.deliver('migrating');
    channel.deliver(null);
    expect(await settled(watch.failure)).toBe('pending');
    watch.dispose();
    expect(channel.listenerCount).toBe(0);
    expect(clock.pending).toBe(0);
    channel.deliver({ phase: 'failed', reason: 'late', detail: '' });
    clock.advance(MIGRATION_DEADLINE_MS);
    expect(await settled(watch.failure)).toBe('pending');
  });
});

describe('retrying a failed upgrade from any tab', () => {
  test('posts a retry request instead of reloading, and waits for the worker', () => {
    const clock = manualClock();
    const channel = fakeChannel();
    let reloads = 0;
    retryDatabaseUpgrade(channel, () => { reloads++; }, clock);
    expect(channel.posted).toEqual([{ request: 'retry' }]);
    expect(reloads).toBe(0);
    expect(clock.pending).toBe(1);
    clock.advance(RETRY_REPLY_MS - 1);
    expect(reloads).toBe(0);
  });

  test('reloads once if the worker has not answered within 5 seconds', () => {
    const clock = manualClock();
    const channel = fakeChannel();
    let reloads = 0;
    retryDatabaseUpgrade(channel, () => { reloads++; }, clock);
    expect(RETRY_REPLY_MS).toBe(5_000);
    clock.advance(RETRY_REPLY_MS);
    expect(reloads).toBe(1);
    clock.advance(RETRY_REPLY_MS * 2);
    expect(reloads).toBe(1);
    expect(channel.listenerCount).toBe(0);
  });

  test('does not reload when the worker answers migrating, failed or reload', () => {
    for (const reply of [
      { phase: 'migrating' }, { phase: 'failed', reason: 'r', detail: 'd' }, { phase: 'reload' },
    ]) {
      const clock = manualClock();
      const channel = fakeChannel();
      let reloads = 0;
      retryDatabaseUpgrade(channel, () => { reloads++; }, clock);
      channel.deliver(reply);
      expect(clock.pending).toBe(0);
      expect(channel.listenerCount).toBe(0);
      clock.advance(RETRY_REPLY_MS * 2);
      expect(reloads).toBe(0);
    }
  });

  test('ignores messages that are not upgrade events, and can be cancelled', () => {
    const clock = manualClock();
    const channel = fakeChannel();
    let reloads = 0;
    const cancel = retryDatabaseUpgrade(channel, () => { reloads++; }, clock);
    channel.deliver({ request: 'status' });
    channel.deliver('migrating');
    expect(clock.pending).toBe(1);
    cancel();
    clock.advance(RETRY_REPLY_MS * 2);
    expect(reloads).toBe(0);
  });

  test('reloads straight away where there is no BroadcastChannel', () => {
    let reloads = 0;
    retryDatabaseUpgrade(null, () => { reloads++; }, manualClock());
    expect(reloads).toBe(1);
  });
});
