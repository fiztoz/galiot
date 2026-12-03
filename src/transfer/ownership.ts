import { LeaderChangedError } from '@electric-sql/pglite/worker';
import type { AppDB } from '../db/client';
import { TRANSFER_LOCK, transferExecutionLock } from './checkpoint';

export type TaskControl = { type: 'pause' | 'cancel'; taskId: string };

const UUID = /^[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}$/i;

export function parseTaskControl(data: unknown): TaskControl | null {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return null;
  if (Reflect.ownKeys(data).length !== 2 || !Object.hasOwn(data, 'type') || !Object.hasOwn(data, 'taskId')) return null;
  const { type, taskId } = data as Record<string, unknown>;
  if ((type !== 'pause' && type !== 'cancel') || typeof taskId !== 'string' || taskId.length !== 36 || !UUID.test(taskId)) return null;
  return { type, taskId: taskId.toLowerCase() };
}

const taskLock = (taskId: string) => `galiot-task-owner-${taskId}`;

/** Held from before the first ledger write until the worker and ledger are settled. */
export async function withTaskOwnership<T>(locks: LockManager | undefined, taskId: string, run: () => Promise<T>): Promise<T> {
  if (!locks) throw new Error('Transfers require Web Locks. Use a supported browser over HTTPS or localhost.');
  return locks.request(TRANSFER_LOCK, { mode: 'shared', ifAvailable: true }, async vault => {
    if (!vault) throw new Error('The vault is being deleted.');
    return locks.request(taskLock(taskId), { ifAvailable: true }, async task => {
      if (!task) throw new Error('This transfer is already busy in another tab.');
      return run();
    });
  });
}

export async function claimResume<T>(db: Pick<AppDB, 'query'>, taskId: string, profileId: string, direction: 'upload' | 'download', ownerId: string): Promise<T> {
  const { rows } = await db.query<T>(
    `UPDATE transfer_tasks SET owner_id = $4, status = 'queued', error_message = NULL, updated_at = NOW()
      WHERE id = $1 AND profile_id = $2 AND direction = $3 AND owner_id IS NULL
        AND (status = 'paused' OR (status = 'failed'
            AND error_message IS DISTINCT FROM 'Canceled by user'))
      RETURNING *`,
    [taskId, profileId, direction, ownerId],
  );
  if (!rows[0]) throw new Error('This transfer is no longer available to resume.');
  return rows[0];
}

export async function parkTransfer(db: Pick<AppDB, 'query'>, taskId: string, ownerId: string | null): Promise<void> {
  await db.query(
    `UPDATE transfer_tasks SET status = 'paused', owner_id = NULL, speed_bytes_sec = 0, updated_at = NOW()
      WHERE id = $1 AND owner_id IS NOT DISTINCT FROM $2::uuid AND status IN ('queued', 'transferring')`,
    [taskId, ownerId],
  );
}

type WatchDB = Pick<AppDB, 'query' | 'exec' | 'onNotification' | 'onLeaderChange'>;

/**
 * Wait for the *actual* task lock to be released. PostgreSQL notifications
 * discover new tasks; a scan covers startup and PGlite leader failover. No
 * heartbeats or timer-based takeover, even when an owner is backgrounded.
 */
export function watchTransferOwners(db: WatchDB, locks: LockManager): () => void {
  const lifetime = new AbortController();
  const { signal } = lifetime;
  const watching = new Set<string>();
  const log = (error: unknown) => {
    if (!signal.aborted) console.error('Could not check transfer ownership:', error);
  };
  function watch(taskId: string) {
    if (signal.aborted || !UUID.test(taskId) || watching.has(taskId)) return;
    watching.add(taskId);
    // Do not hold a vault lock while waiting on a living owner; a wipe must
    // never wait on a recovery request. If a wipe wins, leave the row alone.
    void locks.request(taskLock(taskId), { signal }, () =>
      // Tab teardown can release the document lock before its worker exits.
      locks.request(transferExecutionLock(taskId), { signal }, () =>
        locks.request(TRANSFER_LOCK, { mode: 'shared', ifAvailable: true }, async vault => {
          if (!vault) return;
          while (!signal.aborted) {
            try {
              const { rows } = await db.query<{ owner_id: string | null }>(
                `SELECT owner_id FROM transfer_tasks WHERE id = $1 AND status IN ('queued', 'transferring')`, [taskId],
              );
              if (rows[0] && !signal.aborted) await parkTransfer(db, taskId, rows[0].owner_id);
              return;
            } catch (error) {
              // An owner's tab may also have hosted the DB. The next RPC
              // waits for the replacement leader; don't drop the watch here.
              if (!(error instanceof LeaderChangedError)) throw error;
            }
          }
        }),
      ),
    ).catch(log).finally(() => watching.delete(taskId));
  }

  // LISTEN is scoped to the shared database worker, which can move to another
  // tab. Don't UNLISTEN on teardown: it would also silence other tabs.
  let scanning = false;
  let rescan = false;
  async function scan() {
    rescan = true;
    if (scanning) return;
    scanning = true;
    try {
      while (rescan && !signal.aborted) {
        rescan = false;
        try {
          await db.exec('LISTEN galiot_transfer_owner');
          const { rows } = await db.query<{ id: string }>(`SELECT id FROM transfer_tasks WHERE status IN ('queued', 'transferring')`);
          for (const row of rows) watch(row.id);
        } catch (error) {
          if (error instanceof LeaderChangedError) rescan = true;
          else log(error);
        }
      }
    } finally {
      scanning = false;
    }
  }
  const stopNotifications = db.onNotification((channel, id) => {
    if (channel === 'galiot_transfer_owner') watch(id);
  });
  const stopLeaderChanges = db.onLeaderChange(() => void scan());
  void scan();
  return () => {
    lifetime.abort();
    stopNotifications();
    stopLeaderChanges();
  };
}
