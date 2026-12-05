import type { AppDB } from '../db/client';
import { removeStaging, STAGING_DIR, TRANSFER_LOCK } from './checkpoint';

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

/** A browser handoff is still in flight. Other errors from the check mean storage could not be read. */
export class PendingHandoffError extends Error {
  constructor() {
    super('A staged download is still being handed off. Try again shortly.');
    this.name = 'PendingHandoffError';
  }
}

/** Called under the exclusive transfer lock before deleting the staging tree. */
export function assertNoPendingHandoffs(): void {
  for (let i = 0; i < localStorage.length; i++) {
    const key = localStorage.key(i);
    if (key?.startsWith('galiot-staging-deadline-')) {
      const deadline = Number(localStorage.getItem(key));
      if (!Number.isFinite(deadline) || deadline > Date.now()) {
        throw new PendingHandoffError();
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

const STAGING_ENTRY = /^(?:task|download)-([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/;

/** Task ids that have staging entries. Entries that do not match `task-<uuid>` or `download-<uuid>` are left alone. */
async function stagedTaskIds(storage: StorageManager): Promise<string[]> {
  try {
    const dir = await (await storage.getDirectory()).getDirectoryHandle(STAGING_DIR);
    const ids = new Set<string>();
    for await (const name of dir.keys()) {
      const id = STAGING_ENTRY.exec(name)?.[1];
      if (id) ids.add(id);
    }
    return [...ids];
  } catch (err) {
    if (err instanceof DOMException && err.name === 'NotFoundError') return [];
    throw err;
  }
}

/** True only when no handoff deadline is recorded, or the recorded one has passed. */
function handoffOver(taskId: string): boolean {
  const stored = localStorage.getItem(deadlineKey(taskId));
  if (stored === null) return true;
  const deadline = Number(stored);
  return Number.isFinite(deadline) && deadline <= Date.now();
}

/**
 * Remove staged files that no task needs: the task row is gone or `completed`,
 * its handoff deadline has passed, and no tab holds its staging lock. Paused,
 * failed and queued tasks keep their partial files so they can resume. Anything
 * uncertain stays. Returns the ids whose files were removed.
 */
export async function sweepOrphanedStaging(
  db: AppDB, locks: LockManager, storage: StorageManager | undefined = globalThis.navigator?.storage,
): Promise<string[]> {
  if (!storage?.getDirectory) return [];
  // List under a shared lock so a wipe cannot run mid-scan. Release it before
  // removing: cleanupStaging takes its own shared lock, and a queued exclusive
  // request would otherwise make that nested request wait on us.
  const staged = await locks.request(TRANSFER_LOCK, { mode: 'shared' }, () => stagedTaskIds(storage));
  if (staged.length === 0) return [];
  const rows = await db.query<{ id: string; status: string }>(
    'SELECT id, status FROM transfer_tasks WHERE id = ANY($1::uuid[])', [staged],
  );
  const status = new Map(rows.rows.map(row => [row.id, row.status]));
  const removed: string[] = [];
  for (const id of staged) {
    const known = status.get(id);
    if (known !== undefined && known !== 'completed') continue;
    if (!handoffOver(id)) continue;
    const free = await locks.request(stagingLock(id), { ifAvailable: true }, lock => lock !== null);
    if (!free) continue;
    await cleanupStaging(locks, id);
    removed.push(id);
  }
  return removed;
}
