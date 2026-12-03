type Row = { status: string; bytes_transferred: number; error_message: string | null } | null;
type Context = { enqueue(key: string): Promise<string>; resume(id: string): Promise<void>; pause(id: string): void; cancel(id: string): void; failWipe(): Promise<void>; row(id: string): Promise<Row> };
type FrameWindow = Window & { coordination?: Context };
const button = document.querySelector<HTMLButtonElement>('#run')!;
const heading = document.querySelector<HTMLElement>('#heading')!;
const log = document.querySelector<HTMLElement>('#log')!;
const frames = document.querySelector<HTMLElement>('#frames')!;
const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));
async function until<T>(label: string, fn: () => Promise<T | false>, timeout = 12000): Promise<T> {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) { const result = await fn(); if (result !== false) return result; await sleep(100); }
  throw new Error(`Timed out: ${label}`);
}
function say(message: string) { log.textContent += `${message}\n`; }
async function open(run: string): Promise<{ frame: HTMLIFrameElement; api: Context }> {
  const frame = document.createElement('iframe');
  frame.title = 'Isolated transfer context';
  frame.hidden = true;
  frame.src = `./coordination-context.html?run=${encodeURIComponent(run)}`;
  frames.append(frame);
  const api = await until('context initialization', async () => (frame.contentWindow as FrameWindow | null)?.coordination ?? false, 30000);
  return { frame, api };
}
async function held(id: string): Promise<boolean> {
  return (await navigator.locks.query()).held?.some(lock => lock.name === `galiot-task-${id}`) ?? false;
}
async function active(api: Context, id: string) {
  return until('task actively transferring with ownership lock', async () => {
    const row = await api.row(id);
    return row?.status === 'transferring' && Number(row.bytes_transferred) > 0 && await held(id) ? row : false;
  });
}
async function status(api: Context, id: string, expected: string) {
  return until(`persisted ${expected}`, async () => { const row = await api.row(id); return row?.status === expected ? row : false; });
}
async function checks() {
  if (!navigator.locks || typeof BroadcastChannel === 'undefined') throw new Error('Web Locks and BroadcastChannel are required');
  const run = crypto.randomUUID();
  const a = await open(run);
  const first = await a.api.enqueue('pause');
  const before = await active(a.api, first);
  let b = await open(run);
  await until('A still progressing after B opens', async () => {
    const row = await b.api.row(first);
    return row?.status === 'transferring' && Number(row.bytes_transferred) > Number(before.bytes_transferred) && await held(first) ? row : false;
  });
  say('PASS: opening B leaves A-owned transfer running');
  b.api.pause(first);
  await status(b.api, first, 'paused');
  await until('pause releases owner lock', async () => !(await held(first)));
  if ((await a.api.row(first))?.status !== 'paused') throw new Error('A does not see paused status');
  say('PASS: B pauses A-owned task and both contexts see persisted paused status');
  // Both tabs have observed the same resumable row; only one may start it.
  const claims = await Promise.allSettled([a.api.resume(first), b.api.resume(first)]);
  if (claims.filter(claim => claim.status === 'fulfilled').length !== 1) throw new Error('Expected exactly one resume claim');
  await active(b.api, first);
  (claims[0]?.status === 'fulfilled' ? b.api : a.api).pause(first);
  await status(b.api, first, 'paused');
  say('PASS: simultaneous resume starts once and peer control follows the new owner');
  const second = await a.api.enqueue('cancel');
  await active(a.api, second);
  b.api.cancel(second);
  const canceled = await status(b.api, second, 'failed');
  if (canceled.error_message !== 'Canceled by user') throw new Error('Cancel was reported as an unrelated failure');
  await until('cancel releases owner lock', async () => !(await held(second)));
  if ((await a.api.row(second))?.status !== 'failed') throw new Error('A does not see canceled status');
  say('PASS: B cancels A-owned task and both contexts see persisted failed status');
  const wipeTask = await b.api.enqueue('failed-wipe');
  await active(b.api, wipeTask);
  try { await a.api.failWipe(); throw new Error('Wipe unexpectedly succeeded'); }
  catch (error) {
    // The injected Error originates in A's realm, not the harness window.
    if (typeof error !== 'object' || error === null || !('message' in error) || error.message !== 'injected wipe failure') throw error;
  }
  const parked = await status(b.api, wipeTask, 'paused');
  await sleep(1200);
  const parkedLater = await b.api.row(wipeTask);
  if (parkedLater?.status !== 'paused' || Number(parkedLater.bytes_transferred) !== Number(parked.bytes_transferred) || await held(wipeTask)) throw new Error('Failed wipe task restarted');
  say('PASS: failed wipe restores peer watcher and parks its stopped task without restart');
  // Closing a non-leader must also recover: there is no database handoff
  // to trigger a fresh scan, so this specifically exercises task notification.
  const peerJob = await b.api.enqueue('peer-orphan');
  await active(a.api, peerJob); b.frame.remove();
  await until('destroyed B releases its task lock', async () => !(await held(peerJob)));
  await status(a.api, peerJob, 'paused');
  say('PASS: owner closure is detected even when the DB leader stays open');
  b = await open(run);
  const third = await a.api.enqueue('orphan');
  await active(a.api, third);
  const survivor = await b.api.enqueue('leader-handoff-survivor');
  const survivorBefore = await active(b.api, survivor);
  a.frame.remove(); // DB leader exits, but B still owns its active transfer
  await until('peer transfer progresses after DB leader exit', async () => {
    const row = await b.api.row(survivor);
    return row?.status === 'transferring' && Number(row.bytes_transferred) > Number(survivorBefore.bytes_transferred) && await held(survivor) ? row : false;
  });
  b.api.pause(survivor);
  await status(b.api, survivor, 'paused');
  await until('surviving peer releases owner lock', async () => !(await held(survivor)));
  say('PASS: peer-owned transfer continues and pauses after DB leader closes');
  await until('destroyed A releases owner lock', async () => !(await held(third)));
  const recovered = await status(b.api, third, 'paused');
  await sleep(1200);
  const later = await b.api.row(third);
  if (later?.status !== 'paused' || Number(later.bytes_transferred) !== Number(recovered.bytes_transferred) || await held(third)) throw new Error('Orphan restarted after recovery');
  say('PASS: abrupt A destruction parks orphan in B without restarting');
}
button.addEventListener('click', () => {
  button.disabled = true; log.textContent = ''; heading.textContent = 'Transfer coordination checks — running'; document.title = 'RUNNING — transfer coordination';
  let timer: ReturnType<typeof setTimeout>;
  void Promise.race([checks(), new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('Overall deadline exceeded')), 90000); })])
    .then(() => { heading.textContent = 'PASS — transfer coordination checks'; document.title = 'PASS — transfer coordination checks'; })
    .catch((error: unknown) => { const message = error instanceof Error ? error.message : String(error); say(`FAIL: ${message}`); heading.textContent = `FAIL — ${message}`; document.title = heading.textContent; })
    .finally(() => { clearTimeout(timer); frames.replaceChildren(); button.disabled = false; });
});
