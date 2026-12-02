import {
  VAULT_CHANNEL,
  VAULT_EVENT_CHANNEL,
  isVaultEvent,
  isVaultResponse,
  type VaultLockReason,
  type VaultMethod,
  type VaultParams,
  type VaultResults,
} from './protocol';
import { ServerCapacityError } from '../s3/admission';

type EventListener = (reason: VaultLockReason) => void;

/**
 * Main-thread facade over the vault worker. All key derivation, encryption
 * and S3 signing happen on the other side of this RPC boundary.
 */
class VaultService {
  private worker: Worker | null = null;
  private nextId = 1;
  private changes: BroadcastChannel | null = null;
  private pending = new Map<number, { resolve: (value: unknown) => void; reject: (err: Error) => void }>();
  private lockedListeners = new Set<EventListener>();
  private deletedListeners = new Set<() => void>();

  /** Lazily spawns the vault worker and wires response routing. */
  private ensureWorker(): Worker {
    if (this.worker) return this.worker;

    const worker = new Worker(new URL('../workers/vault.worker.ts', import.meta.url), {
      type: 'module',
    });

    worker.addEventListener('message', (event: MessageEvent<unknown>) => {
      const data = event.data;

      if (isVaultResponse(data)) {
        const entry = this.pending.get(data.id);
        if (!entry) return;
        this.pending.delete(data.id);
        if (data.ok) {
          entry.resolve(data.result);
        } else {
          entry.reject(data.reason === 'capacity' ? new ServerCapacityError(data.error) : new Error(data.error));
        }
        return;
      }

      if (isVaultEvent(data) && data.event === 'locked') {
        const reason = data.reason ?? 'inactivity';
        for (const listener of this.lockedListeners) {
          listener(reason);
        }
      } else if (data && (data as { channel?: unknown }).channel === VAULT_EVENT_CHANNEL) {
        // Future events are routed here.
        void 0;
      } else {
        // Ignore unrelated messages (e.g. during worker startup).
        void 0;
      }
    });

    worker.addEventListener('error', (event) => {
      const err = new Error(event.message || 'Vault worker failed');
      for (const [, entry] of this.pending) {
        entry.reject(err);
      }
      this.pending.clear();
    });

    if (typeof BroadcastChannel !== 'undefined' && !this.changes) {
      this.changes = new BroadcastChannel('galiot-vault-changes');
      this.changes.onmessage = ({ data }) => {
        if (typeof data?.generation !== 'string') return;
        void this.call('vault.invalidate', { generation: data.generation }).then(() => {
          if (data.deleted === true) this.notifyDeleted();
        });
      };
    }
    this.worker = worker;
    return worker;
  }

  /** Invokes a method on the vault worker. */
  public call<M extends VaultMethod>(
    method: M,
    params: VaultParams[M] = undefined as VaultParams[M],
    transfer: Transferable[] = [],
  ): Promise<VaultResults[M]> {
    const worker = this.ensureWorker();
    const id = this.nextId++;

    return new Promise<VaultResults[M]>((resolve, reject) => {
      this.pending.set(id, {
        resolve: resolve as (value: unknown) => void,
        reject,
      });
      try {
        worker.postMessage({ channel: VAULT_CHANNEL, id, method, params }, transfer);
      } catch (error) {
        this.pending.delete(id);
        reject(error);
      }
    });
  }

  /** Subscribes to vault lock events (manual or idle timeout). Returns unsubscribe. */
  public onLocked(listener: EventListener): () => void {
    this.lockedListeners.add(listener);
    return () => this.lockedListeners.delete(listener);
  }

  /** Subscribes to explicit vault deletion events after storage wipe completes. */
  public onDeleted(listener: () => void): () => void {
    this.deletedListeners.add(listener);
    return () => this.deletedListeners.delete(listener);
  }

  public notifyReplacement(generation: string, deleted: boolean): void {
    this.changes?.postMessage({ generation, deleted });
    if (deleted) this.notifyDeleted();
  }

  /** Broadcasts that the vault was deleted and storage wiped. */
  public notifyDeleted(): void {
    for (const listener of this.deletedListeners) {
      listener();
    }
  }

  /**
   * Hands one end of a MessageChannel to the vault worker so it can sign
   * requests for the transfer worker. The transfer worker's end is never
   * seen by this thread's code, and no credential values pass through here.
   */
  public attachTransferPort(port: MessagePort): Promise<void> {
    const worker = this.ensureWorker();
    const id = this.nextId++;

    return new Promise<void>((resolve, reject) => {
      this.pending.set(id, {
        resolve: () => resolve(),
        reject,
      });
      worker.postMessage(
        {
          channel: VAULT_CHANNEL,
          id,
          method: 'vault.attachTransferPort',
          params: { port },
        },
        [port],
      );
    });
  }
}

export const vaultService = new VaultService();
