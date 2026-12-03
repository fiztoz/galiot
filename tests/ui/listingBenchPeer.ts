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
      const { rows: [row] } = await db.query<{ total: number; fresh: number; tail: number }>(`
        SELECT count(*)::int AS total,
               count(*) FILTER (WHERE starts_with(filename, $4) AND NOT is_dir)::int AS fresh,
               count(*) FILTER (WHERE key = $5)::int AS tail
        FROM objects_cache WHERE profile_id = $1 AND bucket = $2 AND prefix = $3
      `, [run, syntheticBucket, prefix, stem, lastKey]);
      if (row?.total !== size || row.fresh !== size || row.tail !== 1) {
        throw new Error(`Peer expected ${size} fresh rows and final page key for ${prefix}; got ${JSON.stringify(row)}`);
      }
    },
  };
  document.getElementById('status')!.textContent = 'Peer connected — separate worker client, same synthetic profile and IndexedDB.';
}

void connect().catch(error => {
  window.listingBenchmarkPeerError = String(error);
  document.getElementById('status')!.textContent = `Peer failed: ${String(error)}`;
});
