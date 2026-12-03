import { PGliteProvider } from '@electric-sql/pglite-react';
import { createRoot } from 'react-dom/client';
import { flushSync } from 'react-dom';
import '../../src/app.css';
import { Explorer } from '../../src/components/Explorer';
import type { ListObjectsResult } from '../../src/s3/client';
import { vaultService } from '../../src/vault/vaultService';
import { openBenchmarkDb, readBenchmarkProfile, syntheticBucket, type BenchmarkPeer, type PeerMetrics } from './listingBenchDb';

const pageSize = 1_000;
const sizes = [1_000, 5_000] as const;
const measuredRuns = 3;
const firstPageIdleMs = 200;
// A watchdog for a stalled stage, not a target for the measured latency.
const stageTimeoutMs = 4 * 60_000;
const refreshSelector = 'button[aria-label="Refresh listing"]';
const loadMoreSelector = 'button[aria-label="Load more objects"]';
const explorer = document.getElementById('explorer')!;
const reactRoot = createRoot(explorer);
const results = document.getElementById('results')!;
const status = document.getElementById('status')!;

interface ListingSample {
  size: number;
  prefix: string;
  stem: string;
  calls: number;
  allowedCalls: number;
  requestError?: Error;
}

const makeSample = (size: number, prefix: string, stem: string): ListingSample =>
  ({ size, prefix, stem, calls: 0, allowedCalls: 1 });
const sampleKey = (sample: ListingSample, index: number) =>
  `${sample.prefix}${sample.stem}${String(index).padStart(5, '0')}.txt`;
const firstName = (sample: ListingSample) => sampleKey(sample, 0).slice(sample.prefix.length);

let current: ListingSample | undefined;
(vaultService as unknown as { call(method: string, params: unknown): Promise<ListObjectsResult> }).call = async (method, params) => {
  const sample = current;
  const { prefix, maxKeys, continuationToken, delimiter } = params as {
    prefix?: string; maxKeys?: number; continuationToken?: string; delimiter?: string;
  };
  if (!sample) throw new Error(`Unexpected synthetic listing request: ${method}`);
  const rejectRequest = (reason: string): never => {
    // Explorer may catch a request error; keep the evidence for benchmark assertions.
    const error = new Error(reason);
    sample.requestError ??= error;
    throw error;
  };
  const offset = sample.calls++ * pageSize;
  if (method !== 's3.list' || prefix !== sample.prefix || maxKeys !== pageSize || delimiter !== '/') {
    rejectRequest(`Unexpected synthetic listing request: ${method}`);
  }
  if (sample.calls > sample.allowedCalls) rejectRequest(`Page fetched without a Load more objects click at offset ${offset}`);
  if (offset >= sample.size || continuationToken !== (offset ? `page-${offset}` : undefined)) {
    rejectRequest(`Unexpected continuation for ${sample.stem} at offset ${offset}`);
  }
  const count = Math.min(pageSize, sample.size - offset);
  const next = offset + count;
  return {
    objects: Array.from({ length: count }, (_, index) => ({
      key: sampleKey(sample, offset + index),
      size: 128, lastModified: '2026-01-01T00:00:00Z', storageClass: 'STANDARD', eTag: 'synthetic',
    })),
    prefixes: [],
    isTruncated: next < sample.size,
    nextContinuationToken: next < sample.size ? `page-${next}` : undefined,
  };
};

const delay = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));
function deadline() {
  let timer = 0;
  const expired = Promise.withResolvers<never>();
  function stage(name: string) {
    clearTimeout(timer);
    status.textContent = name;
    timer = window.setTimeout(() => expired.reject(new Error(`No stage completed in ${stageTimeoutMs / 1_000}s: ${name}`)), stageTimeoutMs);
  }
  return { expired: expired.promise, stage, clear: () => clearTimeout(timer) };
}

function intersectsViewport(row: HTMLElement, grid: HTMLElement): boolean {
  // Clip against the Explorer scroll viewport, not the virtual grid height.
  const clip = grid.parentElement?.getBoundingClientRect();
  const bounds = row.getBoundingClientRect();
  return !!clip && Math.min(bounds.bottom, clip.bottom, innerHeight) > Math.max(bounds.top, clip.top, 0) &&
    Math.min(bounds.right, clip.right, innerWidth) > Math.max(bounds.left, clip.left, 0);
}

function waitForFreshRow(sample: ListingSample, signal: AbortSignal): Promise<number> {
  return new Promise((resolve, reject) => {
    const selector = `[aria-selected][aria-label="${firstName(sample)}"]`;
    let frame = 0;
    const observer = new MutationObserver(check);
    function cleanUp() {
      observer.disconnect();
      cancelAnimationFrame(frame);
      signal.removeEventListener('abort', abort);
    }
    function abort() {
      cleanUp();
      reject(signal.reason);
    }
    function check() {
      const row = explorer.querySelector<HTMLElement>(selector);
      const grid = row?.closest<HTMLElement>('[role="grid"]');
      if (row && grid && intersectsViewport(row, grid)) {
        const observed = performance.now();
        cleanUp();
        resolve(observed);
      }
    }
    signal.addEventListener('abort', abort, { once: true });
    observer.observe(explorer, { childList: true, subtree: true, attributes: true, attributeFilter: ['aria-label'] });
    // Check geometry once initial layout is available even if React made no subsequent DOM mutations.
    frame = requestAnimationFrame(check);
  });
}

async function connectPeer(run: string, signal: AbortSignal) {
  const frame = document.createElement('iframe');
  const url = new URL('./listingBenchPeer.html', location.href);
  url.searchParams.set('run', run);
  frame.src = url.href;
  frame.title = 'Synthetic shared-database peer';
  frame.className = 'block h-10 w-full';
  document.getElementById('peer')!.append(frame);
  while (!signal.aborted) {
    if (frame.contentWindow?.listingBenchmarkPeerError) throw new Error(frame.contentWindow.listingBenchmarkPeerError);
    if (frame.contentWindow?.listingBenchmarkPeer) return frame.contentWindow.listingBenchmarkPeer;
    await delay(40);
  }
  throw signal.reason;
}

const ms = (value: number) => value.toFixed(1);
function describePeer(peer: PeerMetrics) {
  const queries = peer.queriesMs;
  return `peer heartbeat ${peer.ticks} ticks, max gap ${ms(peer.maxTickGapMs)} ms; ` +
    `DB ${queries.length} probes, max ${queries.length ? `${ms(Math.max(...queries))} ms` : 'n/a'}, ` +
    `${peer.lateQueries} completed after window, ${peer.busyTicks} busy ticks`;
}

function report(tag: 'h2' | 'p', message: string) {
  const entry = document.createElement(tag);
  entry.textContent = message;
  entry.className = tag === 'h2' ? 'font-semibold' : 'text-sm';
  results.append(entry);
}

function expectCalls(sample: ListingSample, expected: number) {
  if (sample.requestError) throw sample.requestError;
  if (sample.calls !== expected) throw new Error(`Expected ${expected} list calls for ${sample.stem}, got ${sample.calls}`);
}

function verifyMounted(sample: ListingSample) {
  const mounted = [...explorer.querySelectorAll('[role="grid"] [aria-selected][aria-label]')];
  if (!mounted.length || mounted.some(row => !row.getAttribute('aria-label')?.startsWith(sample.stem))) {
    throw new Error(`Mixed or missing mounted rows for ${sample.stem}`);
  }
}

async function waitForPage(sample: ListingSample, count: number, hasMore: boolean, signal: AbortSignal) {
  const expected = `${count} loaded items`;
  for (;;) {
    signal.throwIfAborted();
    if (sample.requestError) throw sample.requestError;
    const more = explorer.querySelector<HTMLButtonElement>(loadMoreSelector);
    if ((hasMore ? more && !more.disabled : !more) &&
        [...explorer.querySelectorAll('span')].some(span => span.textContent?.startsWith(expected))) {
      return { observed: performance.now(), more };
    }
    await delay(16);
  }
}

async function finishFolder(sample: ListingSample, peer: BenchmarkPeer, signal: AbortSignal, peerWindow?: Promise<PeerMetrics>) {
  const pages = Math.ceil(sample.size / pageSize);
  // Also check immediately at the first fresh render, before any wait can hide an eager request.
  expectCalls(sample, 1);
  verifyMounted(sample);
  for (let page = 1; page <= pages; page++) {
    const count = Math.min(page * pageSize, sample.size);
    const { observed, more } = await waitForPage(sample, count, page < pages, signal);
    // Stop/drain the first-page probe window before issuing verification queries.
    if (page === 1) await peerWindow;
    if (page === 1 && more) await delay(firstPageIdleMs);
    signal.throwIfAborted();
    expectCalls(sample, page);
    verifyMounted(sample);
    await peer.assertCache(sample.prefix, sample.stem, sampleKey(sample, count - 1), count);
    signal.throwIfAborted();
    expectCalls(sample, page);
    if (!more) return observed;
    if (!more.isConnected || more.disabled) throw new Error(`Load more objects became unavailable after page ${page}`);
    // No continuation is allowed until the harness explicitly clicks this control.
    sample.allowedCalls++;
    more.click();
  }
  throw new Error('Folder did not finish loading');
}

function summarize(timings: number[]) {
  const sorted = [...timings].sort((a, b) => a - b);
  return `median ${ms(sorted[1]!)} ms (range ${ms(sorted[0]!)}–${ms(sorted[2]!)} ms)`;
}

async function runBenchmark(signal: AbortSignal, stage: (name: string) => void) {
  stage('Preparing benchmark…');
  if (window.top !== window) throw new Error('Open the benchmark as a top-level foreground page');
  const run = crypto.randomUUID();
  const db = await openBenchmarkDb(run);
  signal.throwIfAborted();
  await db.query(`INSERT INTO profiles (id, name, protocol, endpoint, region, bucket, encrypted_credentials)
    VALUES ($1, 'Synthetic listing benchmark', 's3', 'https://s3.example.com', 'us-east-1', $2, '{}')`, [run, syntheticBucket]);
  const profile = await readBenchmarkProfile(db, run);
  signal.throwIfAborted();
  const peer = await connectPeer(run, signal);
  peer.start();
  await delay(600);
  signal.throwIfAborted();
  const baseline = await peer.stop();
  if (!baseline.ticks || !baseline.queriesMs.length) throw new Error('Idle peer baseline had no ticks or queries');
  report('h2', 'Idle peer baseline (600 ms)');
  report('p', describePeer(baseline));

  for (const size of sizes) {
    const prefix = `objects-${size}/`;
    const warm = makeSample(size, prefix, 'warmup-row-');
    current = warm;
    stage(`Warming ${size.toLocaleString()} with a full listing…`);
    const ready = waitForFreshRow(warm, signal);
    flushSync(() => reactRoot.render(<PGliteProvider db={db}>
      <Explorer db={db} profile={profile} routePrefix={prefix} onBack={() => {}} />
    </PGliteProvider>));
    await ready;
    await finishFolder(warm, peer, signal);

    const firstTimings: number[] = [];
    const fullTimings: number[] = [];
    let previous = warm;
    for (let index = 1; index <= measuredRuns; index++) {
      signal.throwIfAborted();
      stage(`Measuring ${size.toLocaleString()}, refresh ${index}/${measuredRuns}…`);
      // Let Explorer finish its idle-state render before the next timed click.
      let button = explorer.querySelector<HTMLButtonElement>(refreshSelector);
      while (!button || button.disabled) {
        await delay(16);
        signal.throwIfAborted();
        button = explorer.querySelector<HTMLButtonElement>(refreshSelector);
      }
      if (!explorer.querySelector(`[aria-selected][aria-label="${firstName(previous)}"]`)) {
        throw new Error('Previous generation was not mounted before refresh');
      }
      const sample = makeSample(size, prefix, `refresh-${index}-row-`);
      current = sample;
      const visible = waitForFreshRow(sample, signal);
      peer.start();
      const started = performance.now();
      button.click();
      const first = await visible - started;
      const peerWindow = peer.stop();
      const [available, concurrent] = await Promise.all([finishFolder(sample, peer, signal, peerWindow), peerWindow]);
      const full = available - started;
      firstTimings.push(first);
      fullTimings.push(full);
      const idle = size > pageSize ? ` and after ${firstPageIdleMs} ms idle in manual mode` : '';
      report('p', `${size.toLocaleString()} objects #${index}: first fresh visible row ${ms(first)} ms; full folder available ${ms(full)} ms. ` +
        `1 call at first render${idle}; ${sample.calls} total calls, ${sample.allowedCalls - 1} Load more clicks; ` +
        `exact cache verified at each page. First-row window: ${describePeer(concurrent)}`);
      previous = sample;
    }
    report('h2', `${size.toLocaleString()} objects — first fresh visible row ${summarize(firstTimings)}`);
    report('h2', `${size.toLocaleString()} objects — full folder available ${summarize(fullTimings)} (scripted paging incl. harness waits)`);
  }
  status.textContent = 'Benchmark complete — 6 measured refreshes passed';
}

// Measure scripted manual paging only, even if a peer read takes over five seconds.
const preferenceKey = 'galiot.folder-auto-load';
const previousPreference = localStorage.getItem(preferenceKey);
localStorage.setItem(preferenceKey, 'manual');
const cancel = new AbortController();
const limit = deadline();
void Promise.race([runBenchmark(cancel.signal, limit.stage), limit.expired]).catch(error => {
  status.textContent = `Benchmark failed: ${String(error)}`;
  cancel.abort(error);
  reactRoot.unmount();
  document.getElementById('peer')!.replaceChildren();
}).finally(() => {
  limit.clear();
  if (previousPreference === null) localStorage.removeItem(preferenceKey);
  else localStorage.setItem(preferenceKey, previousPreference);
});
