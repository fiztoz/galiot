import { expect, spyOn, test } from 'bun:test';
import { armStagingHandoff, assertNoPendingHandoffs, cleanupStaging, holdStaging } from './stagingLifetime';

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
