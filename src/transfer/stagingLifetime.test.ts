import { expect, spyOn, test } from 'bun:test';
import type { AppDB } from '../db/client';
import { armStagingHandoff, assertNoPendingHandoffs, cleanupStaging, holdStaging, sweepOrphanedStaging } from './stagingLifetime';

// A shared lock service stands in for two independent browser contexts.
function lockService(): LockManager {
  const active = new Map<string, { shared: number; exclusive: boolean }>();
  const queues = new Map<string, Array<() => boolean>>();
  function pump(name: string) {
    const queue = queues.get(name);
    while (queue?.length && queue[0]!()) queue.shift();
  }
  return {
    request(name: string, options: LockOptions | LockGrantedCallback<unknown>, callback?: LockGrantedCallback<unknown>) {
      const opts = typeof options === 'function' ? {} : options;
      const run = typeof options === 'function' ? options : callback!;
      return new Promise((resolve, reject) => {
        const attempt = () => {
          const state = active.get(name) ?? { shared: 0, exclusive: false };
          const shared = opts.mode === 'shared';
          if (state.exclusive || (!shared && state.shared)) {
            if (opts.ifAvailable) { Promise.resolve(run(null)).then(resolve, reject); return true; }
            return false;
          }
          if (shared) state.shared++; else state.exclusive = true;
          active.set(name, state);
          Promise.resolve().then(() => run({ name, mode: shared ? 'shared' : 'exclusive' } as Lock)).then(resolve, reject).finally(() => {
            if (shared) state.shared--; else state.exclusive = false;
            pump(name);
          });
          return true;
        };
        const queue = queues.get(name) ?? [];
        queues.set(name, queue);
        queue.push(attempt);
        pump(name);
      });
    },
  } as unknown as LockManager;
}

test('peer cleanup waits for browser handoff, including owner exit', async () => {
  const previous = Object.getOwnPropertyDescriptor(globalThis.navigator, 'storage');
  const previousLocal = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  const values = new Map<string, string>();
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: {
    get length() { return values.size; },
    key: (index: number) => [...values.keys()][index] ?? null,
    setItem: (key: string, value: string) => values.set(key, value),
    getItem: (key: string) => values.get(key) ?? null,
    removeItem: (key: string) => values.delete(key),
  } });
  const removed: string[] = [];
  Object.defineProperty(globalThis.navigator, 'storage', { configurable: true, value: {
    getDirectory: async () => ({ getDirectoryHandle: async () => ({
      removeEntry: async (name: string) => { removed.push(name); },
    }) }),
  } });
  let now = Date.now();
  const clock = spyOn(Date, 'now').mockImplementation(() => now);
  try {
    const locks = lockService();
    const releaseOwner = await holdStaging(locks, 'one');
    expect(() => assertNoPendingHandoffs()).not.toThrow();
    now += 31_000;
    armStagingHandoff('one', 50); // click, then the document immediately exits
    releaseOwner();
    expect(() => assertNoPendingHandoffs()).toThrow();
    const peerCleanup = cleanupStaging(locks, 'one');
    await new Promise(resolve => setTimeout(resolve, 5));
    expect(removed).toEqual([]);
    now += 50;
    await peerCleanup;
    expect(removed).toEqual(['task-one', 'download-one']);
    expect(values.size).toBe(0);
  } finally {
    clock.mockRestore();
    if (previous) Object.defineProperty(globalThis.navigator, 'storage', previous);
    else Reflect.deleteProperty(globalThis.navigator, 'storage');
    if (previousLocal) Object.defineProperty(globalThis, 'localStorage', previousLocal);
    else Reflect.deleteProperty(globalThis, 'localStorage');
  }
});

const ids = {
  orphan: '00000000-0000-4000-8000-000000000001',
  completed: '00000000-0000-4000-8000-000000000002',
  paused: '00000000-0000-4000-8000-000000000003',
  handoff: '00000000-0000-4000-8000-000000000004',
  held: '00000000-0000-4000-8000-000000000005',
};

/** In-memory OPFS staging tree and localStorage, plus a task ledger for the sweep. */
async function sweepHarness(
  entries: string[], tasks: Record<string, string>, run: (env: {
    locks: LockManager; entries: Set<string>; values: Map<string, string>; sweep: () => Promise<string[]>;
  }) => Promise<void>,
) {
  const previous = Object.getOwnPropertyDescriptor(globalThis.navigator, 'storage');
  const previousLocal = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  const values = new Map<string, string>();
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: {
    get length() { return values.size; },
    key: (index: number) => [...values.keys()][index] ?? null,
    setItem: (key: string, value: string) => values.set(key, value),
    getItem: (key: string) => values.get(key) ?? null,
    removeItem: (key: string) => values.delete(key),
  } });
  const present = new Set(entries);
  const storage = { getDirectory: async () => ({ getDirectoryHandle: async () => ({
    async *keys() { yield* [...present]; },
    removeEntry: async (name: string) => {
      if (!present.delete(name)) throw new DOMException('Missing', 'NotFoundError');
    },
  }) }) } as unknown as StorageManager;
  Object.defineProperty(globalThis.navigator, 'storage', { configurable: true, value: storage });
  const db = { query: async (_sql: string, params: unknown[]) => ({
    rows: (params[0] as string[]).filter(id => id in tasks).map(id => ({ id, status: tasks[id] })),
  }) } as unknown as AppDB;
  try {
    const locks = lockService();
    await run({ locks, entries: present, values, sweep: () => sweepOrphanedStaging(db, locks, storage) });
  } finally {
    if (previous) Object.defineProperty(globalThis.navigator, 'storage', previous);
    else Reflect.deleteProperty(globalThis.navigator, 'storage');
    if (previousLocal) Object.defineProperty(globalThis, 'localStorage', previousLocal);
    else Reflect.deleteProperty(globalThis, 'localStorage');
  }
}

test('sweep removes an orphan download with no task row', async () => {
  await sweepHarness([`download-${ids.orphan}`], {}, async ({ entries, sweep }) => {
    expect(await sweep()).toEqual([ids.orphan]);
    expect(entries.size).toBe(0);
  });
});

test('sweep removes a completed task whose handoff deadline has passed', async () => {
  await sweepHarness([`download-${ids.completed}`], { [ids.completed]: 'completed' }, async ({ entries, values, sweep }) => {
    values.set(`galiot-staging-deadline-${ids.completed}`, String(Date.now() - 1_000));
    expect(await sweep()).toEqual([ids.completed]);
    expect(entries.size).toBe(0);
    expect(values.size).toBe(0);
  });
});

test('sweep keeps a paused task so it can resume', async () => {
  const names = [`download-${ids.paused}`, `task-${ids.paused}`];
  await sweepHarness(names, { [ids.paused]: 'paused' }, async ({ entries, sweep }) => {
    expect(await sweep()).toEqual([]);
    expect([...entries]).toEqual(names);
  });
});

test('sweep keeps a task still within its handoff deadline', async () => {
  await sweepHarness([`download-${ids.handoff}`], { [ids.handoff]: 'completed' }, async ({ entries, values, sweep }) => {
    values.set(`galiot-staging-deadline-${ids.handoff}`, String(Date.now() + 30_000));
    expect(await sweep()).toEqual([]);
    expect([...entries]).toEqual([`download-${ids.handoff}`]);
  });
});

test('sweep keeps a task whose staging lock is held elsewhere and never waits for it', async () => {
  await sweepHarness([`download-${ids.held}`], {}, async ({ locks, entries, sweep }) => {
    const release = await holdStaging(locks, ids.held);
    try {
      expect(await sweep()).toEqual([]);
      expect([...entries]).toEqual([`download-${ids.held}`]);
    } finally { release(); }
  });
});

test('sweep leaves entries that are not task-<uuid> or download-<uuid> alone', async () => {
  const names = ['download-not-a-uuid', 'notes.txt', `other-${ids.orphan}`];
  await sweepHarness(names, {}, async ({ entries, sweep }) => {
    expect(await sweep()).toEqual([]);
    expect([...entries]).toEqual(names);
  });
});
