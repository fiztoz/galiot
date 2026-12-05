/**
 * Folder-listing live query benchmark.
 *
 * Seeds one folder with N cached objects (default 10,000), subscribes to the
 * exact SQL Explorer builds for the listing, and times how long a single-row
 * upsert takes to reach the subscriber with `live.query` (what Explorer used)
 * and with `live.incrementalQuery` keyed on `key` (not adopted, see result). It also
 * checks that both deliver the rows in the same order as a fresh query.
 *
 * In-process PGlite: this measures the database and diff work, not the
 * worker postMessage or React render.
 *
 * Result (2026-12-05, 10,000 rows + 50 folders, in-process PGlite, median of 20
 * single-row upserts): incremental keyed on `key` was about 10 ms slower than
 * `live.query` (34.9 ms vs 24.4 ms). The worker boundary was not measured, so
 * the smaller cross-tab payload is unproven. Explorer therefore stays on
 * `useLiveQuery`.
 *
 * Usage: bun run scripts/bench-livequery.ts [rowCount] [iterations]
 */

import { PGlite } from '@electric-sql/pglite';
import { live } from '@electric-sql/pglite/live';
import { pg_trgm } from '@electric-sql/pglite/contrib/pg_trgm';
import { runMigrations } from '../src/db/migrations';
import { buildObjectQuery, EMPTY_FILTERS } from '../src/db/queries';

const ROWS = Number(process.argv[2] ?? 10_000);
const ITERATIONS = Number(process.argv[3] ?? 20);
const PROFILE_ID = '55555555-5555-4555-8555-555555555555';
const BUCKET = 'bench';
const PREFIX = 'folder/';

const median = (values: number[]) => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)]!;

async function main() {
  const db = await PGlite.create({ extensions: { pg_trgm, live } });
  await runMigrations(db);
  await db.query(
    `INSERT INTO profiles (id, name, protocol, endpoint, region, bucket, encrypted_credentials)
     VALUES ($1, 'bench', 's3', 'https://s3.example.com', 'us-east-1', $2, '{"iv":"x","ciphertext":"y"}')`,
    [PROFILE_ID, BUCKET],
  );
  const dirs = Array.from({ length: 50 }, (_, i) => `sub-${String(i).padStart(3, '0')}`);
  await db.query(
    `INSERT INTO objects_cache (profile_id, bucket, key, prefix, filename, is_dir, size)
     SELECT $1, $2, $3 || 'file-' || lpad(g::text, 6, '0') || '.bin', $3, 'file-' || lpad(g::text, 6, '0') || '.bin', false, g
       FROM generate_series(1, $4::int) g`,
    [PROFILE_ID, BUCKET, PREFIX, ROWS],
  );
  for (const dir of dirs) {
    await db.query(
      `INSERT INTO objects_cache (profile_id, bucket, key, prefix, filename, is_dir, size) VALUES ($1, $2, $3, $4, $5, true, 0)`,
      [PROFILE_ID, BUCKET, `${PREFIX}${dir}/`, PREFIX, dir],
    );
  }
  await db.exec('ANALYZE objects_cache');

  const revision = (await db.query<{ r: string }>(`SELECT xmin::text AS r FROM profiles WHERE id = $1`, [PROFILE_ID])).rows[0]!.r;
  const { query, params } = buildObjectQuery({ profileId: PROFILE_ID, bucket: BUCKET, prefix: PREFIX, filters: EMPTY_FILTERS });
  // Same wrapper Explorer builds (src/components/Explorer.tsx listSql).
  const sql = `WITH objects_cache AS (
        SELECT o.* FROM public.objects_cache o WHERE EXISTS (
          SELECT 1 FROM profiles WHERE id = $1 AND xmin::text = $${params.length + 1}
        )
      ) ${query}`;
  const args = [...params, revision];

  type Row = { key: string; size: number | string };
  const upsert = (key: string, size: number, isDir = false) => db.query(
    `INSERT INTO objects_cache (profile_id, bucket, key, prefix, filename, is_dir, size)
     VALUES ($1, $2, $3, $4, $5, $6, $7)
     ON CONFLICT (profile_id, bucket, key) DO UPDATE SET size = EXCLUDED.size, cached_at = NOW()`,
    [PROFILE_ID, BUCKET, key, PREFIX, key.slice(PREFIX.length).replace(/\/$/, ''), isDir, size],
  );
  const remove = (key: string) => db.query(`DELETE FROM objects_cache WHERE key = $1`, [key]);

  for (const mode of ['query', 'incrementalQuery'] as const) {
    let latest: Row[] = [];
    let waiter: (() => void) | undefined;
    const callback = (results: { rows: Row[] }) => { latest = results.rows; waiter?.(); };
    const nextUpdate = () => new Promise<void>(resolve => { waiter = resolve; });
    const subscription = mode === 'query'
      ? await db.live.query<Row>({ query: sql, params: args, callback })
      : await db.live.incrementalQuery<Row>({ query: sql, params: args, key: 'key', callback });
    latest = subscription.initialResults.rows;

    const timings: number[] = [];
    for (let i = 0; i < ITERATIONS; i += 1) {
      const pending = nextUpdate();
      const start = performance.now();
      await upsert(`${PREFIX}file-${String(1 + ((i * 487) % ROWS)).padStart(6, '0')}.bin`, 10_000_000 + i);
      await pending;
      timings.push(performance.now() - start);
    }

    // Order check: inserts at the front, middle and end, a new folder, and a removal.
    const edits: (() => Promise<unknown>)[] = [
      () => upsert(`${PREFIX}a-first.bin`, 1),
      () => upsert(`${PREFIX}file-005000a.bin`, 1),
      () => upsert(`${PREFIX}zzz-last.bin`, 1),
      () => upsert(`${PREFIX}sub-025a/`, 0, true),
      () => remove(`${PREFIX}file-000100.bin`),
    ];
    for (const edit of edits) {
      const pending = nextUpdate();
      await edit();
      await pending;
    }
    await new Promise(resolve => setTimeout(resolve, 50));
    const fresh = (await db.query<Row>(sql, args)).rows;
    const sameOrder = fresh.length === latest.length && fresh.every((row, i) => row.key === latest[i]!.key);
    console.log(`${mode.padEnd(16)} rows=${ROWS}+${dirs.length}  upsert-to-subscriber ms: median ${median(timings).toFixed(1)}, ` +
      `min ${Math.min(...timings).toFixed(1)}, max ${Math.max(...timings).toFixed(1)} (n=${ITERATIONS}); ` +
      `delivered ${latest.length} rows, order matches fresh query: ${sameOrder}`);
    // Stand-in for the worker boundary: what posting this full result to a tab costs.
    const clones: number[] = [];
    for (let i = 0; i < 10; i += 1) {
      const start = performance.now();
      structuredClone(latest);
      clones.push(performance.now() - start);
    }
    console.log(`${' '.repeat(16)} structuredClone of the full ${latest.length}-row result: median ${median(clones).toFixed(1)} ms ` +
      `(a diff-only message carries 1 row instead)`);
    await subscription.unsubscribe();
    // Reset the folder for the next mode.
    for (const key of [`${PREFIX}a-first.bin`, `${PREFIX}file-005000a.bin`, `${PREFIX}zzz-last.bin`, `${PREFIX}sub-025a/`]) await remove(key);
    await upsert(`${PREFIX}file-000100.bin`, 100);
  }
  await db.close();
}

await main();
process.exit(0);
