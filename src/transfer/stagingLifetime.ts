import { removeStaging, TRANSFER_LOCK } from './checkpoint';

const stagingLock = (taskId: string) => `galiot-staging-${taskId}`;
const deadlineKey = (taskId: string) => `galiot-staging-deadline-${taskId}`;
export const HANDOFF_MS = 30_000;

/** Reserve the file while the caller holds task ownership (including the shared transfer lock). */
export async function holdStaging(locks: LockManager, taskId: string): Promise<() => void> {
  let acquired!: () => void;
  let release!: () => void;
  const ready = new Promise<void>(resolve => { acquired = resolve; });
  const held = new Promise<void>(resolve => { release = resolve; });
  // Don't wait behind cleanup: it may be waiting for a shared transfer lock
  // while a wipe waits for this task to give up its existing transfer lock.
  const request = locks.request(stagingLock(taskId), { mode: 'exclusive', ifAvailable: true }, async lock => {
    if (!lock) throw new Error('Staged download is being removed or handed off.');
    acquired();
    await held;
  });
  await Promise.race([ready, request]);
  return release;
}

/** Arm under both locks immediately before click, with no async gap. Returns a rollback for a failed click. */
export function armStagingHandoff(taskId: string, duration = HANDOFF_MS): () => void {
  // Document locks disappear on tab exit, but the browser may still consume
  // the file. The deadline is also what makes an exclusive wipe refuse.
  const storage = localStorage;
  const key = deadlineKey(taskId);
  const previous = storage.getItem(key);
  storage.setItem(key, String(Date.now() + duration));
  return () => {
    if (previous === null) storage.removeItem(key);
    else storage.setItem(key, previous);
  };
}

/** Called under the exclusive transfer lock before deleting the staging tree. */
export function assertNoPendingHandoffs(): void {
  for (let i = 0; i < localStorage.length; i++) {
    const key = localStorage.key(i);
    if (key?.startsWith('galiot-staging-deadline-')) {
      const deadline = Number(localStorage.getItem(key));
      if (!Number.isFinite(deadline) || deadline > Date.now()) {
        throw new Error('A staged download is still being handed off. Try again shortly.');
      }
    }
  }
}

/** Queue cleanup without blocking the UI; a peer's handoff may still be active. */
export async function cleanupStaging(locks: LockManager, taskId: string): Promise<void> {
  await locks.request(stagingLock(taskId), async () => {
    const deadline = Number(localStorage.getItem(deadlineKey(taskId)) ?? 0);
    const delay = deadline - Date.now();
    if (delay > 0) await new Promise(resolve => setTimeout(resolve, delay));
    await locks.request(TRANSFER_LOCK, { mode: 'shared' }, () => removeStaging(taskId));
    localStorage.removeItem(deadlineKey(taskId));
  });
}
