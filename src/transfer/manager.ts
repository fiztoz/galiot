import { LeaderChangedError } from '@electric-sql/pglite/worker';
import type { AppDB, ConnectionRow } from '../db/client';
import { profileConfig } from '../db/objects';
import { getSealedCredentials } from '../vault/repository';
import { vaultService } from '../vault/vaultService';
import { sessionCacheKey, transferTargetIdentity } from './session';
import type { EncryptedPayload } from '../vault/crypto';
import { removeStaging, TRANSFER_LOCK } from './checkpoint';
import { DEFAULT_PART_SIZE, clampConcurrency } from './planner';
import { armStagingHandoff, assertNoPendingHandoffs, cleanupStaging, HANDOFF_MS, holdStaging, sweepOrphanedStaging } from './stagingLifetime';
import { claimResume, parkTransfer, parseTaskControl, watchTransferOwners, withTaskOwnership } from './ownership';
import type { TaskControl } from './ownership';
import type {
  CompletedPart,
  DownloadDestination,
  DownloadJob,
  TransferCommand,
  TransferEvent,
  TransferWorkerEvent,
  UploadJob,
} from './protocol';

export interface TransferTaskRow {
  id: string;
  profile_id: string;
  direction: 'upload' | 'download';
  remote_key: string;
  local_path: string | null;
  file_size: number;
  bytes_transferred: number;
  status: 'queued' | 'transferring' | 'paused' | 'completed' | 'failed';
  speed_bytes_sec: number;
  upload_id: string | null;
  upload_fingerprint?: string | null;
  part_size?: number | null;
  error_message: string | null;
  created_at: Date | string;
  updated_at: Date | string;
}

export interface UploadOptions {
  partSize?: number;
  concurrency?: number;
  /**
   * Per-file relative paths (folder picks and directory drops), parallel to
   * `files`. When absent, each file lands under its own name.
   */
  relativePaths?: string[];
}

/** A batch of uploads stopped partway. `queued` holds the ids that were already started. */
export class PartialEnqueueError extends Error {
  constructor(readonly queued: string[], readonly total: number, override readonly cause: unknown) {
    super(cause instanceof Error ? cause.message : String(cause));
    this.name = 'PartialEnqueueError';
  }
}

/** One file of a batch download. `destination` defaults to OPFS staging. */
export interface DownloadItem {
  key: string;
  size: number | null;
  destination?: DownloadDestination;
  localPath?: string | null;
}
interface DownloadContext {
  profile: ConnectionRow;
  credentials: EncryptedPayload;
  target: ReturnType<typeof profileConfig>;
  identity: string;
}

type Listener = (event: TransferEvent) => void;
type TerminalEvent = Extract<TransferEvent, { type: 'done' | 'error' | 'paused' | 'canceled' }>;
interface Attempt {
  db: AppDB;
  ownerId: string;
  generation: number;
  claimed: boolean;
  dispatched: boolean;
  persisted: boolean;
  wiping: boolean;
  settled?: boolean;
  events?: Promise<void>;
  pendingControl?: TaskControl;
  terminal?: TerminalEvent;
  finish: () => void;
}

/** Retry only idempotent ledger writes for an attempt whose task lock is held. */
async function persistOwned<T>(attempt: Attempt, write: (uncertain: boolean) => Promise<T>, settleDuringWipe = false): Promise<T | undefined> {
  let uncertain = false;
  while (!attempt.wiping || settleDuringWipe) {
    try {
      return await write(uncertain);
    } catch (error) {
      if (!(error instanceof LeaderChangedError)) throw error;
      // The next RPC waits for the replacement leader. The previous one may have committed.
      uncertain = true;
    }
  }
}

/** Progress writes are throttled so the DB is not hammered by chunk events. */
const PROGRESS_WRITE_MS = 400;

function triggerFileDownload(taskId: string, file: File, filename: string, canEmit: () => boolean, finished: () => void): boolean {
  const url = URL.createObjectURL(file);
  let anchor: HTMLAnchorElement | undefined;
  let issued = false;
  try {
    anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = filename;
    anchor.rel = 'noopener';
    document.body.appendChild(anchor);
    if (!canEmit()) return false;
    const disarm = armStagingHandoff(taskId);
    try { anchor.click(); }
    catch (error) { disarm(); throw error; }
    issued = true;
    setTimeout(() => {
      try { URL.revokeObjectURL(url); }
      finally { finished(); }
    }, HANDOFF_MS);
    return true;
  } finally {
    // DOM cleanup must not change the outcome of an already-issued click.
    try { anchor?.remove(); }
    catch (error) { console.error('Could not remove download anchor:', error); }
    if (!issued) URL.revokeObjectURL(url);
  }
}

/** Authorize both a fresh dispatch and a resume against the immutable ledger entry and live profile. */
export async function matchesStoredTarget(db: AppDB, job: DownloadJob | UploadJob, ownerId?: string): Promise<boolean> {
  const result = await db.query<ConnectionRow & { target_identity: string | null; encrypted_credentials: EncryptedPayload | string }>(
    `SELECT p.*, t.target_identity FROM transfer_tasks t JOIN profiles p ON p.id = t.profile_id
     WHERE t.id = $1 AND p.id = $2 AND t.remote_key = $3 AND t.direction = $4
       AND ($5::uuid IS NULL OR (t.owner_id = $5 AND t.status = 'queued'))`,
    [job.taskId, job.profileId, job.key, 'file' in job ? 'upload' : 'download', ownerId ?? null],
  );
  const row = result.rows[0];
  if (!row?.target_identity || row.protocol !== 's3') return false;
  const credentials: EncryptedPayload = typeof row.encrypted_credentials === 'string'
    ? JSON.parse(row.encrypted_credentials) : row.encrypted_credentials;
  const live = { ...profileConfig(row), profileId: row.id, credentials };
  const proposed = { ...job.target, profileId: job.profileId, credentials: job.credentials };
  return sessionCacheKey(live) === sessionCacheKey(proposed) &&
    row.target_identity === await transferTargetIdentity(proposed);
}

/**
 * Main-thread coordinator for the transfer worker.
 *
 * Responsibilities: job bookkeeping, persisting progress to PGlite, and
 * handing the signing channel to the vault worker. It never sees raw S3
 * credentials — only sealed blobs travel through here.
 */
class TransferManager {
  private worker: Worker | null = null;
  private db: AppDB | null = null;
  private listeners = new Set<Listener>();
  private lastProgressWrite = new Map<string, number>();
  private initPromise: Promise<void> | null = null;

  private channel: BroadcastChannel | null = null;
  private generation = 0;
  private deleting = false;
  private sweptStaging = false;
  private profileChanges = new Map<string, number>();
  private events: Promise<void> = Promise.resolve();
  private directoryTargets = new Map<string, DownloadDestination>();
  private attempts = new Map<string, Attempt>();
  private operations = new Set<Promise<void>>();
  private stopRecovery?: () => void;

  private broadcast(message: TaskControl | { type: 'stop' | 'recover' } | { type: 'invalidate-profile'; profileId: string }): void {
    if (this.channel) {
      this.channel.postMessage(message);
    } else if (typeof BroadcastChannel !== 'undefined') {
      const channel = new BroadcastChannel('galiot-transfer-control');
      channel.postMessage(message);
      channel.close();
    }
  }

  private stop(wiping = true): void {
    ++this.generation;
    this.worker?.terminate();
    this.worker = null;
    this.initPromise = null;
    if (wiping) {
      this.stopRecovery?.();
      this.stopRecovery = undefined;
    }
    for (const attempt of this.attempts.values()) {
      attempt.wiping ||= wiping;
      attempt.finish();
    }
    this.lastProgressWrite.clear();
    this.profileChanges.clear();
    this.directoryTargets.clear();
    // Issued browser downloads own their grace timer. A wipe may be refused,
    // so stopping workers must not revoke their object URLs or release staging.
  }

  /** Stop writers in all tabs, take exclusive ownership of staging, then perform the vault wipe. */
  async withVaultDeletion<T>(wipe: () => Promise<T>): Promise<T> {
    const locks = globalThis.navigator?.locks;
    if (!locks) throw new Error('Vault replacement requires Web Locks to stop transfers safely across tabs.');
    this.deleting = true;
    this.stop();
    this.broadcast({ type: 'stop' });
    try {
      const run = async () => {
        await this.events;
        await Promise.allSettled(this.operations);
        assertNoPendingHandoffs();
        await removeStaging();
        return wipe();
      };
      return await locks.request(TRANSFER_LOCK, run);
    } catch (error) {
      this.deleting = false;
      this.resumeRecovery();
      this.broadcast({ type: 'recover' });
      throw error;
    } finally {
      this.deleting = false;
    }
  }

  private resumeRecovery(): void {
    const locks = globalThis.navigator?.locks;
    if (!this.deleting && this.db && locks) this.stopRecovery ??= watchTransferOwners(this.db, locks);
  }

  invalidateProfile(profileId: string): void {
    const command = { type: 'invalidate-profile', profileId } as const;
    this.profileChanged(profileId);
    this.broadcast(command);
  }

  private profileChanged(profileId: string): void {
    this.profileChanges.set(profileId, (this.profileChanges.get(profileId) ?? 0) + 1);
    this.worker?.postMessage({ type: 'invalidate-profile', profileId } satisfies TransferCommand);
  }

  /** Spawns the transfer worker and wires the worker↔worker signing port. */
  init(db: AppDB): Promise<void> {
    if (this.initPromise) return this.initPromise;

    this.db = db;
    if (this.deleting) return Promise.reject(new Error('The vault is being deleted.'));
    if (!this.channel && typeof BroadcastChannel !== 'undefined') {
      this.channel = new BroadcastChannel('galiot-transfer-control');
      this.channel.onmessage = ({ data }) => {
        if (data?.type === 'stop') this.stop();
        else if (data?.type === 'recover') this.resumeRecovery();
        else if (data?.type === 'invalidate-profile' && typeof data.profileId === 'string') this.profileChanged(data.profileId);
        else {
          const control = parseTaskControl(data);
          if (control) this.deliverControl(control);
        }
      };
    }
    // Recovery needs only the shared ledger, not an unlocked vault or a
    // working signing port. Without Web Locks, do not guess that a tab died.
    const locks = globalThis.navigator?.locks;
    if (locks) this.stopRecovery ??= watchTransferOwners(db, locks);
    if (locks && !this.sweptStaging) {
      // Once per page load, without delaying init. Leftovers are only wasted quota.
      this.sweptStaging = true;
      void sweepOrphanedStaging(db, locks).catch(error => console.error('Could not sweep staged downloads:', error));
    }
    const generation = this.generation;
    this.initPromise = (async () => {
      const worker = new Worker(new URL('../workers/transfer.worker.ts', import.meta.url), {
        type: 'module',
      });
      worker.addEventListener('message', ({ data }: MessageEvent<TransferWorkerEvent>) => {
        const attempt = this.attempts.get(data.taskId);
        if (!attempt?.dispatched || attempt.settled || generation !== this.generation) return;
        attempt.events = this.events = this.events.then(async () => {
          if (attempt.wiping || attempt.settled) return;
          if (data.type === 'settled') {
            attempt.settled = true;
            try {
              if (attempt.terminal) await this.handleEvent(attempt.terminal, attempt);
            } finally {
              attempt.finish();
            }
          } else if (!attempt.terminal) {
            if (data.type === 'done' || data.type === 'paused' || data.type === 'canceled' || data.type === 'error') {
              attempt.terminal = data;
            } else await this.handleEvent(data, attempt);
          }
        }).catch(error => console.error('Could not persist transfer state:', error));
      });
      const workerFailed = (event: Event) => {
        if (generation !== this.generation) return;
        console.error('Transfer worker stopped:', (event as ErrorEvent).message ?? event.type);
        this.stop(false);
      };
      worker.addEventListener('error', workerFailed);
      worker.addEventListener('messageerror', workerFailed);
      this.worker = worker;

      // One end goes to the transfer worker, the other to the vault worker.
      // MessagePorts transfer by reference, so no data flows through here.
      const channel = new MessageChannel();
      worker.postMessage({ type: 'attach-signing-port', port: channel.port1 }, [channel.port1]);
      await vaultService.attachTransferPort(channel.port2);
    })();

    this.initPromise.catch(() => {
      if (generation === this.generation) this.stop(false);
    });
    return this.initPromise;
  }

  subscribe(listener: Listener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private requireDb(): AppDB {
    if (!this.db) throw new Error('TransferManager not initialized');
    return this.db;
  }

  private post(command: TransferCommand, generation = this.generation): void {
    if (this.deleting || generation !== this.generation || !this.worker) throw new Error('Transfer worker stopped.');
    this.worker.postMessage(command);
  }

  private start(
    taskId: string, generation: number, prepare: (attempt: Attempt) => Promise<DownloadJob | UploadJob>,
  ): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      const db = this.requireDb();
      const operation = withTaskOwnership(globalThis.navigator?.locks, taskId, async () => {
        if (generation !== this.generation || !this.worker) throw new Error('Transfer worker stopped.');
        if (this.attempts.has(taskId)) throw new Error('This transfer is already busy.');
        let finish = () => {};
        const finished = new Promise<void>(resolve => { finish = resolve; });
        const attempt: Attempt = {
          db, ownerId: crypto.randomUUID(), generation, claimed: false, dispatched: false, persisted: false, wiping: false, finish,
        };
        this.attempts.set(taskId, attempt);
        try {
          const job = await prepare(attempt);
          const revision = this.profileChanges.get(job.profileId);
          const authorized = await matchesStoredTarget(db, job, attempt.ownerId);
          if (generation !== this.generation) throw new Error('Transfer worker stopped.');
          if (!authorized || revision !== this.profileChanges.get(job.profileId)) {
            const message = 'This task’s original connection cannot be verified. Queue a new transfer for the intended destination.';
            await this.handleEvent({ type: 'error', taskId, message }, attempt);
            throw new Error(message);
          }
          if ('file' in job) this.post({ type: 'upload', job }, generation);
          else this.post({ type: 'download', job }, generation);
          attempt.dispatched = true;
          if (attempt.pendingControl) this.deliverControl(attempt.pendingControl);
          resolve();
          await finished;
        } finally {
          try {
            // A stopped worker can leave writes in flight. Drain this attempt's
            // events before parking or releasing the task and vault locks.
            await attempt.events;
            if (attempt.claimed && !attempt.persisted) {
              await persistOwned(attempt, () => parkTransfer(db, taskId, attempt.ownerId));
            }
          } finally {
            this.attempts.delete(taskId);
            this.lastProgressWrite.delete(taskId);
          }
        }
      });
      this.operations.add(operation);
      void operation.then(() => this.operations.delete(operation), error => {
        this.operations.delete(operation);
        reject(error);
      });
    });
  }

  /** Queues local files for upload into `prefix` of the given connection. */
  async enqueueUploads(
    profile: ConnectionRow,
    prefix: string,
    files: File[],
    options: UploadOptions = {},
  ): Promise<string[]> {
    if (files.length === 0) return [];
    const generation = this.generation;
    const db = this.requireDb();
    await this.init(db);
    const credentials = await getSealedCredentials(db, profile.id, profile.profile_revision);
    const target = profileConfig(profile);
    const identity = await transferTargetIdentity({ ...target, profileId: profile.id, credentials });
    const taskIds: string[] = [];

    for (let i = 0; i < files.length; i += 1) {
      const file = files[i] as File;
      const relative = options.relativePaths?.[i] ?? file.name;
      const key = `${prefix}${relative}`;
      const taskId = crypto.randomUUID();

      try {
        await this.start(taskId, generation, async attempt => {
          // The id is fresh, so a retry after an uncertain commit is a no-op.
          // Settle during a wipe too: this insert is not conditional on one.
          const written = await persistOwned(attempt, () => db.query(
            `INSERT INTO transfer_tasks
               (id, profile_id, direction, remote_key, local_path, file_size, bytes_transferred, status, target_identity, owner_id)
             VALUES ($1, $2, 'upload', $3, $4, $5, 0, 'queued', $6, $7)
             ON CONFLICT (id) DO NOTHING`,
            [taskId, profile.id, key, relative, file.size, identity, attempt.ownerId],
          ), true);
          if (!written) throw new Error('Transfer worker stopped.');
          attempt.claimed = true;
          return {
            taskId, profileId: profile.id, target, credentials, key, prefix, file,
            partSize: options.partSize ?? DEFAULT_PART_SIZE,
            concurrency: clampConcurrency(options.concurrency ?? 4),
          };
        });
      } catch (error) {
        // Report what was already queued so the caller does not queue it again.
        if (taskIds.length > 0) throw new PartialEnqueueError(taskIds, files.length, error);
        throw error;
      }
      taskIds.push(taskId);
    }

    return taskIds;
  }

  /**
   * Queues a resumable download. `destination` decides where bytes land: OPFS
   * staging (handed to the browser on completion) or straight into a local
   * folder for dual-pane mode.
   */
  async enqueueDownload(
    profile: ConnectionRow,
    key: string,
    size: number | null,
    destination: DownloadDestination = { kind: 'staged' },
    localPath: string | null = null,
  ): Promise<string> {
    const generation = this.generation;
    const db = this.requireDb();
    await this.init(db);
    const context = await this.downloadContext(db, profile);
    return this.startDownload(db, generation, context, { key, size, destination, localPath });
  }

  /**
   * Queues many downloads of one connection. The sealed credentials and the
   * target identity are read once; every task still goes through `start()`, so
   * each keeps its own ownership lock and its own `matchesStoredTarget` check.
   * A task that fails lands in `failed` and does not stop the others. If
   * `beforeEach` throws, the batch stops there and that item and every
   * remaining one are reported in `failed` with that error.
   */
  async enqueueDownloads(
    profile: ConnectionRow,
    items: DownloadItem[],
    options: { beforeEach?: (item: DownloadItem) => Promise<void> } = {},
  ): Promise<{ queued: string[]; failed: { key: string; error: string }[] }> {
    const queued: string[] = [];
    const failed: { key: string; error: string }[] = [];
    if (items.length === 0) return { queued, failed };
    const generation = this.generation;
    const db = this.requireDb();
    await this.init(db);
    const context = await this.downloadContext(db, profile);
    const describe = (error: unknown) => error instanceof Error ? error.message : String(error);

    for (let i = 0; i < items.length; i += 1) {
      const item = items[i] as DownloadItem;
      try {
        await options.beforeEach?.(item);
      } catch (error) {
        for (const rest of items.slice(i)) failed.push({ key: rest.key, error: describe(error) });
        break;
      }
      try {
        queued.push(await this.startDownload(db, generation, context, item));
      } catch (error) {
        failed.push({ key: item.key, error: describe(error) });
      }
    }
    return { queued, failed };
  }

  /** What every download of one connection shares: read once per batch. */
  private async downloadContext(db: AppDB, profile: ConnectionRow): Promise<DownloadContext> {
    const credentials = await getSealedCredentials(db, profile.id, profile.profile_revision);
    const target = profileConfig(profile);
    const identity = await transferTargetIdentity({ ...target, profileId: profile.id, credentials });
    return { profile, credentials, target, identity };
  }

  private async startDownload(
    db: AppDB, generation: number, { profile, credentials, target, identity }: DownloadContext, item: DownloadItem,
  ): Promise<string> {
    const { key, size } = item;
    const destination = item.destination ?? { kind: 'staged' as const };
    const localPath = item.localPath ?? null;
    const taskId = crypto.randomUUID();

    await this.start(taskId, generation, async attempt => {
      await db.query(
        `INSERT INTO transfer_tasks
           (id, profile_id, direction, remote_key, local_path, file_size, bytes_transferred, status, target_identity, owner_id)
         VALUES ($1, $2, 'download', $3, $4, $5, 0, 'queued', $6, $7)`,
        [taskId, profile.id, key, localPath, size ?? 0, identity, attempt.ownerId],
      );
      attempt.claimed = true;
      if (generation === this.generation && destination.kind === 'directory') this.directoryTargets.set(taskId, destination);
      return { taskId, profileId: profile.id, target, credentials, key, expectedSize: size, destination };
    });
    return taskId;
  }

  /**
   * Resumes a paused multipart upload. Browsers cannot retain File handles
   * across reloads. The worker verifies the reselected file's content before reusing parts.
   */
  async resumeUpload(profile: ConnectionRow, task: TransferTaskRow, file: File): Promise<void> {
    const generation = this.generation;
    const db = this.requireDb();
    await this.init(db);
    if (file.size !== Number(task.file_size)) {
      throw new Error(
        `File size mismatch: task expects ${task.file_size} bytes, picked ${file.size}`,
      );
    }

    const credentials = await getSealedCredentials(db, profile.id, profile.profile_revision);
    await this.start(task.id, generation, async attempt => {
      const stored = await claimResume<TransferTaskRow>(db, task.id, profile.id, 'upload', attempt.ownerId);
      attempt.claimed = true;
      const partsRes = await db.query<{
        part_number: number;
        start_byte: number | string;
        end_byte: number | string;
        etag: string | null;
      }>(
        `SELECT part_number, start_byte, end_byte, etag
           FROM transfer_parts WHERE task_id = $1 AND status = 'completed'
          ORDER BY part_number ASC`,
        [task.id],
      );
      const completedParts: CompletedPart[] = partsRes.rows.map((row) => {
        const startByte = Number(row.start_byte);
        const endByte = Number(row.end_byte);
        return { partNumber: Number(row.part_number), eTag: row.etag ?? '', startByte, endByte, size: endByte - startByte + 1 };
      });
      return {
        taskId: task.id, profileId: profile.id, target: profileConfig(profile), credentials,
        key: stored.remote_key, file, partSize: Number(stored.part_size) || DEFAULT_PART_SIZE,
        concurrency: 4, uploadId: stored.upload_id ?? undefined, uploadFingerprint: stored.upload_fingerprint, completedParts,
      };
    });
  }

  /**
   * Reuses revision-bound staging. After a reload the local folder handle is gone,
   * so the browser download picker receives the finished file.
   */
  async resumeDownload(profile: ConnectionRow, task: TransferTaskRow): Promise<void> {
    const generation = this.generation;
    const db = this.requireDb();
    await this.init(db);
    const credentials = await getSealedCredentials(db, profile.id, profile.profile_revision);

    await this.start(task.id, generation, async attempt => {
      const stored = await claimResume<TransferTaskRow>(db, task.id, profile.id, 'download', attempt.ownerId);
      attempt.claimed = true;
      return {
        taskId: task.id, profileId: profile.id, target: profileConfig(profile), credentials,
        key: stored.remote_key, expectedSize: Number(stored.file_size) || null,
        destination: this.directoryTargets.get(task.id) ?? { kind: 'staged' },
      };
    });
  }

  private deliverControl(control: TaskControl): boolean {
    const attempt = this.attempts.get(control.taskId);
    if (!attempt || !this.worker || this.deleting) return false;
    if (attempt.dispatched) this.worker.postMessage(control satisfies TransferCommand);
    else if (attempt.pendingControl?.type !== 'cancel') attempt.pendingControl = control;
    return true;
  }

  private control(type: TaskControl['type'], taskId: string): void {
    const message = parseTaskControl({ type, taskId });
    if (message && !this.deliverControl(message)) this.broadcast(message);
  }

  pause(taskId: string): void { this.control('pause', taskId); }

  cancel(taskId: string): void { this.control('cancel', taskId); }

  /**
   * Aborts the task's incomplete multipart upload on S3. Its parts are stored
   * (and billed) until then, and nothing else ever lists them. Returns a note
   * when the upload cannot be reached any more; throws when S3 refused, so the
   * caller keeps the row and the upload id.
   */
  private async abortStoredUpload(task: Pick<TransferTaskRow, 'id' | 'profile_id' | 'remote_key' | 'upload_id' | 'status'>):
    Promise<string | null> {
    if (!task.upload_id || task.status === 'completed') return null;
    const db = this.requireDb();
    const result = await db.query<ConnectionRow & { target_identity: string | null; encrypted_credentials: EncryptedPayload | string }>(
      `SELECT p.*, t.target_identity FROM transfer_tasks t JOIN profiles p ON p.id = t.profile_id WHERE t.id = $1`,
      [task.id],
    );
    const row = result.rows[0];
    const credentials: EncryptedPayload | undefined = row && (typeof row.encrypted_credentials === 'string'
      ? JSON.parse(row.encrypted_credentials) : row.encrypted_credentials);
    // Abort only at the route the upload was started on, never a re-pointed connection.
    if (!row || !credentials || !row.target_identity ||
        row.target_identity !== await transferTargetIdentity({ ...profileConfig(row), profileId: row.id, credentials })) {
      return `${task.remote_key}: the connection changed, so its incomplete S3 upload could not be cancelled. ` +
        'A bucket lifecycle rule for incomplete multipart uploads will remove the stored parts.';
    }
    await vaultService.call('s3.abortUpload', {
      profile: profileConfig(row),
      credentials: { sealed: credentials },
      key: task.remote_key,
      uploadId: task.upload_id,
    });
    return null;
  }

  private async forgetTask(taskId: string): Promise<void> {
    await this.requireDb().query(`DELETE FROM transfer_tasks WHERE id = $1`, [taskId]);
    this.directoryTargets.delete(taskId);
    this.queueStagingCleanup(taskId);
  }

  private queueStagingCleanup(taskId: string): void {
    const locks = globalThis.navigator?.locks;
    if (locks) void cleanupStaging(locks, taskId).catch(error => console.error('Could not release staged download:', error));
  }

  /**
   * Before a connection is deleted (its tasks cascade away), cancel every
   * incomplete upload it started. Best effort: returns what could not be
   * cancelled so the caller can say so.
   */
  async discardProfileUploads(db: AppDB, profileId: string): Promise<string[]> {
    this.db ??= db;
    this.invalidateProfile(profileId);
    const tasks = await db.query<TransferTaskRow>(
      `SELECT * FROM transfer_tasks WHERE profile_id = $1 AND upload_id IS NOT NULL AND status <> 'completed'`,
      [profileId],
    );
    const problems: string[] = [];
    for (const task of tasks.rows) {
      try {
        const note = await this.abortStoredUpload(task);
        if (note) problems.push(note);
      } catch (error) {
        problems.push(`${task.remote_key}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    return problems;
  }

  /**
   * Before a connection is deleted (its tasks cascade away), queue removal of
   * the staged file of each of its downloads: the rows go, the files would not.
   */
  async discardProfileDownloads(db: AppDB, profileId: string): Promise<void> {
    this.db ??= db;
    this.invalidateProfile(profileId);
    const tasks = await db.query<{ id: string }>(
      `SELECT id FROM transfer_tasks WHERE profile_id = $1 AND direction = 'download'`, [profileId],
    );
    for (const { id } of tasks.rows) this.queueStagingCleanup(id);
  }

  /** Removes a finished or paused task, cancelling its incomplete S3 upload first. */
  async removeTask(taskId: string): Promise<void> {
    const db = this.requireDb();
    await this.removeInactiveTask(db, taskId, true);
  }

  private async removeInactiveTask(db: AppDB, taskId: string, includePaused: boolean): Promise<void> {
    await withTaskOwnership(globalThis.navigator?.locks, taskId, async () => {
      // A peer could have resumed the row since the drawer rendered. Recheck
      // under the claim lock before aborting a multipart upload or removing it.
      const task = (await db.query<TransferTaskRow>(
        `SELECT * FROM transfer_tasks WHERE id = $1 AND owner_id IS NULL AND
           (status IN ('completed', 'failed') OR ($2 AND status = 'paused'))`, [taskId, includePaused],
      )).rows[0];
      if (!task) return;
      const note = await this.abortStoredUpload(task);
      await this.forgetTask(taskId);
      if (note) throw new Error(`Removed. ${note}`);
    });
  }

  async clearFinished(): Promise<void> {
    const db = this.requireDb();
    const finished = await db.query<TransferTaskRow>(
      `SELECT * FROM transfer_tasks WHERE status IN ('completed', 'failed')`,
    );
    const problems: string[] = [];
    for (const task of finished.rows) {
      try {
        await this.removeInactiveTask(db, task.id, false);
      } catch (error) {
        problems.push(`${task.remote_key}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    if (problems.length) throw new Error(problems.join(' '));
  }

  private async handleEvent(event: TransferEvent, attempt: Attempt): Promise<void> {
    const { db } = attempt;
    const canEmit = () => !attempt.wiping && !this.deleting && attempt.generation === this.generation;
    let emitted: TransferEvent = event;

    switch (event.type) {
      case 'upload-created':
        await persistOwned(attempt, () => db.transaction(async tx => {
          const { rows } = await tx.query(
            `UPDATE transfer_tasks SET upload_id = $2, upload_fingerprint = $3, part_size = $4,
                bytes_transferred = 0, status = 'transferring', updated_at = NOW()
              WHERE id = $1 AND owner_id = $5 AND upload_id IS DISTINCT FROM $2 RETURNING id`,
            [event.taskId, event.uploadId, event.fingerprint, event.partSize, attempt.ownerId],
          );
          // Reset parts atomically only for a new upload ID. A lost commit
          // response must not make a retry reset an already-saved checkpoint.
          if (rows.length) await tx.query('DELETE FROM transfer_parts WHERE task_id = $1', [event.taskId]);
        }));
        break;

      case 'part-complete':
        await persistOwned(attempt, () => db.query(
          `INSERT INTO transfer_parts (task_id, part_number, start_byte, end_byte, etag, status)
           SELECT id, $2, $3, $4, $5, 'completed' FROM transfer_tasks WHERE id = $1 AND owner_id = $6
           ON CONFLICT (task_id, part_number)
           DO UPDATE SET etag = EXCLUDED.etag, status = 'completed'`,
          [
            event.taskId,
            event.part.partNumber,
            event.part.startByte,
            event.part.endByte,
            event.part.eTag,
            attempt.ownerId,
          ],
        ));
        break;

      case 'progress': {
        const now = Date.now();
        const last = this.lastProgressWrite.get(event.taskId) ?? 0;
        if (now - last < PROGRESS_WRITE_MS) break;
        await persistOwned(attempt, () => db.query(
          `UPDATE transfer_tasks
              SET bytes_transferred = $2, speed_bytes_sec = $3, status = 'transferring',
                  updated_at = NOW()
            WHERE id = $1 AND owner_id = $4`,
          [event.taskId, event.bytesTransferred, event.speedBytesSec, attempt.ownerId],
        ));
        if (canEmit()) this.lastProgressWrite.set(event.taskId, now);
        break;
      }

      case 'paused':
      case 'done':
      case 'canceled':
      case 'error': {
        let terminalEvent = event;
        let issued = false;
        const staged = event.type === 'done' && event.stagedFile;
        if (staged && canEmit()) {
          // Persist readiness without relinquishing ownership or claiming that
          // the browser received the file. Leader retry is safe in this phase.
          const ready = await persistOwned(attempt, async () => {
            const { rows } = await db.query(
              `UPDATE transfer_tasks SET status = 'transferring', bytes_transferred = $2, speed_bytes_sec = 0,
                updated_at = NOW() WHERE id = $1 AND owner_id = $3 AND status IN ('queued', 'transferring') RETURNING id`,
              [event.taskId, event.totalBytes, attempt.ownerId],
            );
            return rows.length > 0;
          });
          if (!ready && canEmit()) return;
          if (ready && canEmit()) {
            let release: (() => void) | undefined;
            try {
              const locks = globalThis.navigator?.locks;
              if (!locks) throw new Error('Downloads require Web Locks.');
              const reserved = release = await holdStaging(locks, event.taskId);
              // No database work or asynchronous gap between arming and click.
              issued = triggerFileDownload(event.taskId, staged, event.filename ?? 'download', canEmit, () => {
                reserved();
                this.queueStagingCleanup(event.taskId);
              });
            } catch (cause) {
              terminalEvent = { type: 'error', taskId: event.taskId, message: `Could not hand off staged download: ${cause instanceof Error ? cause.message : String(cause)}` };
              emitted = terminalEvent;
            } finally {
              if (!issued) release?.();
            }
          }
        }
        if (!canEmit() && !issued) {
          // A refused wipe must leave an unissued download retryable. Park
          // under the still-held locks before the exclusive wipe can proceed.
          if (staged) {
            await persistOwned(attempt, () => parkTransfer(db, event.taskId, attempt.ownerId), true);
            attempt.persisted = true;
          }
          return;
        }
        const status = terminalEvent.type === 'paused' ? 'paused' : terminalEvent.type === 'done' ? 'completed' : 'failed';
        const bytes = terminalEvent.type === 'paused' ? terminalEvent.bytesTransferred : terminalEvent.type === 'done' ? terminalEvent.totalBytes : null;
        const error = terminalEvent.type === 'canceled' ? 'Canceled by user' : terminalEvent.type === 'error' ? terminalEvent.message.slice(0, 500) : null;
        // Once clicked, finish the guarded ledger write even if a wipe starts.
        // The wipe waits for task ownership and must respect the durable grace.
        const persisted = await persistOwned(attempt, async uncertain => {
          const { rows } = await db.query(
            `UPDATE transfer_tasks SET status = $2, bytes_transferred = COALESCE($3, bytes_transferred),
                    speed_bytes_sec = 0, error_message = $4, owner_id = NULL, updated_at = NOW()
              WHERE id = $1 AND owner_id = $5 RETURNING id`,
            [event.taskId, status, bytes, error, attempt.ownerId],
          );
          if (rows.length) return true;
          if (!uncertain || (attempt.wiping && !issued)) return false;
          // Our task lock excludes resume, parking and removal. If the first
          // UPDATE committed but lost its response, it cleared our owner ID.
          const terminal = await db.query(
            `SELECT id FROM transfer_tasks WHERE id = $1 AND owner_id IS NULL AND status = $2
              AND ($3::bigint IS NULL OR bytes_transferred = $3) AND speed_bytes_sec = 0
              AND error_message IS NOT DISTINCT FROM $4`,
            [event.taskId, status, bytes, error],
          );
          return terminal.rows.length > 0;
        }, issued);
        if (!persisted) return;
        attempt.persisted = true;
        if (!canEmit()) return;
        if (terminalEvent.type === 'done' || terminalEvent.type === 'canceled') this.directoryTargets.delete(event.taskId);
        break;
      }
    }
    for (const listener of this.listeners) {
      if (!canEmit()) break;
      listener(emitted);
    }
  }
}

export const transferManager = new TransferManager();
