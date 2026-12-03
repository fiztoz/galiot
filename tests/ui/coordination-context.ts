import { LeaderChangedError, PGliteWorker } from '@electric-sql/pglite/worker';
import { live } from '@electric-sql/pglite/live';
import type { AppDB, ConnectionRow } from '../../src/db/client';
import { transferManager, type TransferTaskRow } from '../../src/transfer/manager';
import { vaultService } from '../../src/vault/vaultService';
import syntheticWorkerUrl from './coordination-transfer.worker.ts?worker&url';

const NativeWorker = window.Worker;
// Only the transfer worker is replaced; PGlite and manager/control code are real.
window.Worker = class extends NativeWorker {
  constructor(url: string | URL, options?: WorkerOptions) {
    if (String(url).includes('transfer.worker')) {
      super(syntheticWorkerUrl, { type: 'module' });
    } else super(url, options);
  }
};
vaultService.attachTransferPort = async port => { port.close(); };

const run = new URLSearchParams(location.search).get('run');
if (!run || !/^[a-f0-9-]{36}$/.test(run)) throw new Error('Missing fixture run ID');
const dataDir = `idb://galiot-ui-coordination-${run}`;
const db = await PGliteWorker.create(new Worker(new URL('./coordination-db.worker.ts', import.meta.url), { type: 'module' }), {
  dataDir, extensions: { live },
}) as AppDB;
await db.waitReady;
await db.query(`INSERT INTO profiles (id, name, protocol, endpoint, region, bucket, path_style, network, encrypted_credentials)
 VALUES ($1, 'Fixture', 's3', 'https://s3.example.com', 'test', 'fixture', true, 'server', $2::jsonb)
 ON CONFLICT (id) DO NOTHING`, [run, JSON.stringify({ iv: 'fixture', ciphertext: 'fixture' })]);
const profile = (await db.query<ConnectionRow>('SELECT * FROM profiles WHERE id = $1', [run])).rows[0];
if (!profile) throw new Error('Fixture profile missing');
await transferManager.init(db);

Object.assign(window, { coordination: {
  enqueue: (key: string) => transferManager.enqueueDownload(profile, key, 1_000_000),
  resume: async (id: string) => {
    const task = (await db.query<TransferTaskRow>('SELECT * FROM transfer_tasks WHERE id = $1', [id])).rows[0];
    if (!task) throw new Error('Missing fixture task');
    await transferManager.resumeDownload(profile, task);
  },
  pause: (id: string) => transferManager.pause(id),
  cancel: (id: string) => transferManager.cancel(id),
  failWipe: () => transferManager.withVaultDeletion(async () => { throw new Error('injected wipe failure'); }),
  row: async (id: string) => (await db.query<{ status: string; bytes_transferred: number; error_message: string | null }>(
    'SELECT status, bytes_transferred, error_message FROM transfer_tasks WHERE id = $1', [id]).catch(error => {
      // The closing tab can be the database leader. This probe is read-only:
      // let the bounded poll retry it, never replay an indeterminate write.
      if (error instanceof LeaderChangedError) return { rows: [] };
      throw error;
    })).rows[0] ?? null,
} });
window.parent.postMessage({ type: 'coordination-ready', run }, location.origin);
