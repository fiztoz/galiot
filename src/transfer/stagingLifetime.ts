import { removeStaging, TRANSFER_LOCK } from './checkpoint';

const stagingLock = (taskId: string) => `galiot-staging-${taskId}`;
const deadlineKey = (taskId: string) => `galiot-staging-deadline-${taskId}`;
export const HANDOFF_MS = 30_000;

/** Hold staging until the browser has had time to consume its object URL. */
export async function holdStaging(locks: LockManager, taskId: string, duration = HANDOFF_MS): Promise<() => void> {
  let acquired!: () => void;
  let release!: () => void;
  const ready = new Promise<void>(resolve => { acquired = resolve; });
  const held = new Promise<void>(resolve => { release = resolve; });
  const request = locks.request(TRANSFER_LOCK, { mode: 'shared', ifAvailable: true }, vault => {
    // The caller is already holding a shared task/transfer lock. Never queue
    // behind an exclusive wipe that is itself waiting for that lock to release.
    if (!vault) throw new Error('The vault is being replaced.');
    return locks.request(stagingLock(taskId), { mode: 'shared', ifAvailable: true }, async lock => {
      if (!lock) throw new Error('Staged download is being removed.');
      acquired();
      await held;
    });
  });
  // Propagate lock request failures rather than leaving the caller waiting forever.
  await Promise.race([ready, request]);
  try {
    // Document locks disappear on tab exit, but a browser download may still
    // consume the file. Persist the grace period for a cleanup in another tab.
    localStorage.setItem(deadlineKey(taskId), String(Date.now() + duration));
  } catch (error) {
    release();
    throw error;
  }
  return release;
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
