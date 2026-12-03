import { live } from '@electric-sql/pglite/live';
import { PGliteWorker } from '@electric-sql/pglite/worker';
import type { AppDB, ConnectionRow } from '../../src/db/client';

export const syntheticBucket = 'listing-benchmark';

export async function openBenchmarkDb(run: string): Promise<AppDB> {
  if (!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(run)) throw new Error('Invalid benchmark run ID');
  // Reuse the fixture-only worker; both documents must elect the same database leader.
  const worker = new Worker(new URL('./coordination-db.worker.ts', import.meta.url), { type: 'module' });
  try {
    return await PGliteWorker.create(worker, {
      dataDir: `idb://galiot-ui-coordination-listing-${run}`,
      extensions: { live },
    }) as AppDB;
  } catch (error) {
    worker.terminate();
    throw error;
  }
}

export async function readBenchmarkProfile(db: AppDB, run: string): Promise<ConnectionRow> {
  const { rows: [profile] } = await db.query<ConnectionRow>(
    `SELECT id, name, protocol, endpoint, region, bucket, path_style, network, storage_class,
      custom_headers, verify_editor_writes, created_at, updated_at FROM profiles WHERE id = $1`, [run],
  );
  if (!profile || profile.bucket !== syntheticBucket) throw new Error('Peer cannot read the shared synthetic profile');
  return profile;
}

export interface PeerMetrics {
  ticks: number;
  maxTickGapMs: number;
  queriesMs: number[];
  lateQueries: number;
  busyTicks: number;
}

export interface BenchmarkPeer {
  start(): void;
  stop(): Promise<PeerMetrics>;
  assertCache(prefix: string, stem: string, lastKey: string, size: number): Promise<void>;
}

declare global {
  interface Window {
    listingBenchmarkPeer?: BenchmarkPeer;
    listingBenchmarkPeerError?: string;
  }
}
