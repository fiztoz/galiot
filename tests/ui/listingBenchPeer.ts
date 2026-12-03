import { openBenchmarkDb, readBenchmarkProfile, syntheticBucket, type PeerMetrics } from './listingBenchDb';

const tickMs = 50;

async function connect() {
  const run = new URLSearchParams(location.search).get('run') ?? '';
  const db = await openBenchmarkDb(run);
  await readBenchmarkProfile(db, run);

  function startWindow() {
    let lastTick = performance.now();
    let stopped = false;
    let pending: Promise<void> | undefined;
    let failure: unknown;
    const metrics: PeerMetrics = { ticks: 0, maxTickGapMs: 0, queriesMs: [], lateQueries: 0, busyTicks: 0 };

    function probe() {
      if (pending || stopped) return;
      const started = performance.now();
      pending = readBenchmarkProfile(db, run).then(() => {
        metrics.queriesMs.push(performance.now() - started);
        if (stopped) metrics.lateQueries++;
      }).catch(error => { failure = error; }).finally(() => { pending = undefined; });
    }

    // Give the listing click a chance to start before issuing the first probe.
    const firstProbe = setTimeout(probe, 0);
    const timer = setInterval(() => {
      const now = performance.now();
      metrics.ticks++;
      metrics.maxTickGapMs = Math.max(metrics.maxTickGapMs, now - lastTick);
      lastTick = now;
      if (pending) metrics.busyTicks++;
      else probe();
    }, tickMs);

    return async () => {
      stopped = true;
      clearTimeout(firstProbe);
      clearInterval(timer);
      // Include the elapsed tail, even if the renderer never got to run a tick.
      metrics.maxTickGapMs = Math.max(metrics.maxTickGapMs, performance.now() - lastTick);
      await pending;
      if (failure) throw failure;
      return metrics;
    };
  }

  let finish: (() => Promise<PeerMetrics>) | undefined;
  window.listingBenchmarkPeer = {
    start() {
      if (finish) throw new Error('Peer already measuring');
      finish = startWindow();
    },
    async stop() {
      if (!finish) throw new Error('Peer not measuring');
      const metrics = await finish();
      finish = undefined;
      return metrics;
    },
    async assertCache(prefix, stem, lastKey, size) {
      // Keys are unique per profile/bucket. Matching every cached row against the
      // expected set at this page boundary rules out missing, stale, or extra keys.
      const { rows: [row] } = await db.query<{ total: number; exact: number; tail: number }>(`
        WITH expected AS (
          SELECT $4::text || lpad(n::text, 5, '0') || '.txt' AS filename
          FROM generate_series(0, $6::int - 1) AS n
        )
        SELECT count(*)::int AS total,
               count(*) FILTER (WHERE expected.filename IS NOT NULL AND NOT cached.is_dir)::int AS exact,
               count(*) FILTER (WHERE cached.key = $5)::int AS tail
        FROM objects_cache AS cached
        LEFT JOIN expected ON cached.filename = expected.filename AND cached.key = $3 || expected.filename
        WHERE cached.profile_id = $1 AND cached.bucket = $2 AND cached.prefix = $3
      `, [run, syntheticBucket, prefix, stem, lastKey, size]);
      if (row?.total !== size || row.exact !== size || row.tail !== 1) {
        throw new Error(`Peer expected exactly ${size} fresh rows through ${lastKey}; got ${JSON.stringify(row)}`);
      }
    },
  };
  document.getElementById('status')!.textContent = 'Peer connected — separate worker client, same synthetic profile and IndexedDB.';
}

void connect().catch(error => {
  window.listingBenchmarkPeerError = String(error);
  document.getElementById('status')!.textContent = `Peer failed: ${String(error)}`;
});
