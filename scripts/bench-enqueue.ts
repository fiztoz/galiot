/**
 * Download enqueue benchmark.
 *
 * Queues N downloads (default 2,000) through the real TransferManager against
 * an in-memory PGlite, with the worker, Web Locks and the vault port stubbed
 * the way src/transfer/manager.test.ts does. Reports ms per queued file for
 * the per-file `enqueueDownload` loop and for the batch `enqueueDownloads`.
 *
 * Usage: bun run scripts/bench-enqueue.ts [count]
 */

import { PGlite } from '@electric-sql/pglite';
import { pg_trgm } from '@electric-sql/pglite/contrib/pg_trgm';
import type { AppDB, ConnectionRow } from '../src/db/client';
import { runMigrations } from '../src/db/migrations';
import { transferManager } from '../src/transfer/manager';
import { vaultService } from '../src/vault/vaultService';

const COUNT = Number(process.argv[2] ?? 2000);
const PROFILE_ID = '44444444-4444-4444-8444-444444444444';

class StubWorker extends EventTarget {
  postMessage(command: { port?: MessagePort }) { command.port?.close(); }
  terminate() {}
}

function stubGlobal(name: string, value: unknown) {
  Object.defineProperty(globalThis, name, { configurable: true, value });
}

async function main() {
  const pg = await PGlite.create(undefined, { extensions: { pg_trgm } });
  await runMigrations(pg);
  const profile = (await pg.query<ConnectionRow>(
    `INSERT INTO profiles (id, name, protocol, endpoint, region, bucket, encrypted_credentials)
     VALUES ($1, 'bench', 's3', 'https://s3.example.com', 'us-east-1', 'bench', '{"iv":"fixture","ciphertext":"sealed"}')
     RETURNING *`, [PROFILE_ID],
  )).rows[0]!;

  const storage = new Map<string, string>();
  stubGlobal('Worker', StubWorker);
  stubGlobal('BroadcastChannel', undefined);
  stubGlobal('navigator', { locks: {
    async request(_name: string, options: unknown, callback?: (lock: { name: string }) => Promise<unknown>) {
      const run = callback ?? options as (lock: { name: string }) => Promise<unknown>;
      return run({ name: _name });
    },
  } });
  stubGlobal('localStorage', {
    get length() { return storage.size; },
    key: (index: number) => [...storage.keys()][index] ?? null,
    setItem: (key: string, value: string) => storage.set(key, value),
    getItem: (key: string) => storage.get(key) ?? null,
    removeItem: (key: string) => storage.delete(key),
  });
  vaultService.attachTransferPort = async port => { port.close(); };

  await transferManager.init({
    query: (sql: string, params?: unknown[]) => pg.query(sql, params),
    transaction: (fn: Parameters<PGlite['transaction']>[0]) => pg.transaction(fn),
    exec: async () => [], onNotification: () => () => {}, onLeaderChange: () => () => {},
  } as unknown as AppDB);

  const batch = (transferManager as unknown as {
    enqueueDownloads?: (profile: ConnectionRow, items: { key: string; size: number | null; localPath?: string | null }[]) => Promise<{
      queued: string[]; failed: { key: string; error: string }[];
    }>;
  }).enqueueDownloads?.bind(transferManager);

  const items = (tag: string) => Array.from({ length: COUNT }, (_, i) => ({ key: `${tag}/file-${i}.bin`, size: 1024, localPath: `file-${i}.bin` }));

  let start = performance.now();
  for (const item of items('per-file')) await transferManager.enqueueDownload(profile, item.key, item.size, { kind: 'staged' }, item.localPath);
  let elapsed = performance.now() - start;
  console.log(`per-file enqueueDownload x${COUNT}: ${elapsed.toFixed(0)} ms total, ${(elapsed / COUNT).toFixed(3)} ms per file`);

  if (batch) {
    start = performance.now();
    const result = await batch(profile, items('batch'));
    elapsed = performance.now() - start;
    console.log(`batch enqueueDownloads x${COUNT}: ${elapsed.toFixed(0)} ms total, ${(elapsed / COUNT).toFixed(3)} ms per file ` +
      `(queued ${result.queued.length}, failed ${result.failed.length})`);
  } else {
    console.log('batch enqueueDownloads: not available');
  }

  await transferManager.withVaultDeletion(async () => {});
  await pg.close();
}

await main();
process.exit(0);
