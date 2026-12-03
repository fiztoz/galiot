// A fixed, same-origin scenario; no automation service or browser driver required.
const id = '00000000-0000-4000-8000-000000000001';
const special = '/snow 雪//100%+#?/';
const route = (prefix: string, account = id) => `/#/folder/${account}/${encodeURIComponent(prefix)}`;
const main = document.querySelector('main')!;
const title = document.querySelector('h1')!;
const report = document.querySelector('pre')!;
const run = document.querySelector<HTMLButtonElement>('#run')!;
const line = (s: string) => { report.textContent += `${s}\n`; };
const assert = (ok: unknown, message: string) => { if (!ok) throw new Error(message); };
const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));
async function until(test: () => unknown, message: string) {
  const deadline = performance.now() + 15000;
  while (!test()) { if (performance.now() >= deadline) throw new Error(`Timed out: ${message}`); await sleep(12); }
}
function frame(url: string) {
  const f = document.createElement('iframe'); f.title = 'Synthetic folder browser'; f.src = url; main.append(f); return f;
}
const doc = (f: HTMLIFrameElement) => f.contentDocument!;
const win = (f: HTMLIFrameElement) => f.contentWindow! as Window & typeof globalThis;
const calls = (f: HTMLIFrameElement) => Number(doc(f).body?.dataset.calls ?? 0);
const anchor = (f: HTMLIFrameElement, prefix: string) => doc(f).querySelector<HTMLAnchorElement>(`nav a[href="${route(prefix)}"]`);
const child = (f: HTMLIFrameElement) => doc(f).querySelector<HTMLElement>('[aria-selected][aria-label="child (folder)"]')!;
async function unlock(f: HTMLIFrameElement) {
  await until(() => doc(f).querySelector('input[type="password"]'), 'real Unlock form');
  assert(calls(f) === 0 && !child(f), 'Explorer listed while gate closed');
  const input = doc(f).querySelector<HTMLInputElement>('input[type="password"]')!;
  Object.getOwnPropertyDescriptor(win(f).HTMLInputElement.prototype, 'value')!.set!.call(input, 'fixture only');
  input.dispatchEvent(new Event('input', { bubbles: true })); input.form!.requestSubmit();
}
async function listing(f: HTMLIFrameElement, prefix: string, after = 0) {
  // A sequence-stamped row prevents stale cache or old prefix rows counting as a completed listing.
  await until(() => {
    const count = calls(f);
    if (count <= after || doc(f).body.dataset.prefix !== prefix || win(f).location.hash !== route(prefix).slice(1)) return false;
    const rect = doc(f).querySelector(`[aria-selected][aria-label="00-listing-${count}.txt"]`)?.getBoundingClientRect();
    return rect && rect.width > 0 && rect.height > 0 && rect.top >= 0 && rect.bottom <= win(f).innerHeight;
  }, `fresh visible row for ${JSON.stringify(prefix)}`);
}
async function transition(f: HTMLIFrameElement, prefix: string, act: () => void) {
  const before = calls(f), start = performance.now(); act(); await listing(f, prefix, before);
  return { ms: performance.now() - start, calls: calls(f) - before };
}
async function scenario() {
  const f = frame(route(special)); f.style.width = '390px';
  await unlock(f); await listing(f, special);
  assert(win(f).innerWidth === 390 && doc(f).documentElement.scrollWidth <= 390, 'Deep path overflows mobile viewport');
  for (const crumb of ['/', '/snow 雪/', '/snow 雪//', special]) assert(anchor(f, crumb), `Missing exact breadcrumb for ${crumb}`);
  line('PASS direct URL held behind real VaultGate; exact Unicode, repeated separators and reserved characters');
  const old = doc(f); win(f).location.reload(); await until(() => doc(f) !== old, 'reload'); await unlock(f); await listing(f, special);
  line('PASS reload re-enters same folder after unlocking');
  const length = win(f).history.length, before = calls(f);
  anchor(f, special)!.click(); await sleep(100);
  assert(win(f).history.length === length && calls(f) === before, 'Duplicate current-folder click added history or listed again');
  await transition(f, '', () => anchor(f, '')!.click());
  await transition(f, special, () => win(f).history.back()); await transition(f, '', () => win(f).history.forward());
  line('PASS empty root prefix, duplicate navigation, browser Back and Forward');
  const firstCount = calls(f);
  const grid = doc(f).querySelector<HTMLElement>('[role="grid"][aria-label="Objects in this folder"]')!;
  const link = child(f).querySelector<HTMLAnchorElement>('a[target="_blank"]')!;
  assert(grid && link.closest('[role="gridcell"]') && !link.closest('[role="option"], [role="listbox"]'), 'Folder link lacks interactive grid semantics');
  assert(link.getAttribute('aria-label') === 'Open child folder in new tab', 'Folder link lacks an accessible name');
  assert(link.href === new URL(route('child/'), location.origin).href && link.target === '_blank' && link.relList.contains('noopener'), 'Missing safe native new-tab link');
  link.focus(); assert(doc(f).activeElement === link && link.tabIndex === 0, 'Link not natively focusable');
  // Observe native eligibility at document bubble, then cancel OS/window creation. Synthetic key events do not trigger UA activation.
  let eligible = false;
  doc(f).addEventListener('click', e => { eligible = !e.defaultPrevented; e.preventDefault(); }, { capture: false, once: true });
  // stopPropagation on a row link is intentional. Inspect modified breadcrumb click, which bubbles normally.
  anchor(f, '')!.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, ctrlKey: true }));
  assert(eligible, 'Modified breadcrumb click intercepted');
  const second = frame(link.href); await unlock(second); await listing(second, 'child/');
  assert(win(f).location.hash === route('').slice(1) && calls(f) === firstCount, 'Second browsing context changed first');
  line('PASS native anchor href, focus, target and modified click; independent browsing context consumes real link');
  second.remove();
  doc(f).querySelector<HTMLButtonElement>('button[title="Grid view"]')!.click();
  await until(() => child(f)?.getAttribute('role') === 'gridcell', 'grid view');
  const gridLink = child(f).querySelector<HTMLAnchorElement>('a[target="_blank"]')!;
  assert(gridLink.closest('[role="gridcell"]') && !gridLink.closest('[role="option"], [role="listbox"]') && gridLink.getAttribute('aria-label') === 'Open child folder in new tab', 'Grid folder link semantics');
  gridLink.focus(); assert(doc(f).activeElement === gridLink && gridLink.tabIndex === 0, 'Grid link not natively focusable');
  assert(gridLink.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })), 'Grid link Enter intercepted');
  doc(f).querySelector<HTMLButtonElement>('button[title="List view"]')!.click();
  await until(() => child(f)?.getAttribute('role') === 'row', 'list view');
  line('PASS list and grid expose named, focusable folder links inside grid cells');
  child(f).click(); await until(() => child(f)?.getAttribute('aria-selected') === 'true', 'folder selection');
  const selectedLink = child(f).querySelector<HTMLAnchorElement>('a[target="_blank"]')!;
  selectedLink.focus();
  const enter = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true });
  assert(selectedLink.dispatchEvent(enter), 'Selected-row shortcut stole Enter from focused new-tab anchor');
  await transition(f, 'child/', () => doc(f).body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })));
  line('PASS Enter opens selected folder');
  f.style.width = '390px'; await until(() => win(f).innerWidth === 390, '390px viewport');
  const nav = doc(f).querySelector<HTMLElement>('nav[aria-label="Folder path"]')!;
  const rect = nav.getBoundingClientRect(), action = child(f).querySelector('a')!.getBoundingClientRect();
  assert(doc(f).documentElement.scrollWidth <= 390 && rect.left >= 0 && rect.right <= 390 && rect.width > 0 && action.left >= 0 && action.right <= 390, 'Mobile breadcrumb or row action overflow');
  line('PASS 390px viewport: no page overflow; breadcrumb and new-tab action fit');
  const samples = [];
  for (let i = 0; i < 12; i++) {
    samples.push(await transition(f, i % 2 ? 'child/' : '', () => {
      if (i % 2) child(f).dispatchEvent(new MouseEvent('dblclick', { bubbles: true })); else anchor(f, '')!.click();
    }));
  }
  const times = samples.map(s => s.ms).sort((a,b) => a-b);
  line(`Warm 390px navigation, 12 transitions × (40 objects + 1 folder), PGlite memory; median ${((times[5]! + times[6]!) / 2).toFixed(1)} ms, p95 ${times[11]!.toFixed(1)} ms (nearest rank). s3.list calls/transition: ${samples.map(s => s.calls).join(', ')}.`);
  line('DOM event → newly fetched visible row bounds, sampled every 12 ms; excludes startup, unlock, real network, signing and display/compositor latency. No hardware-specific time threshold.');
  assert(samples.every(s => s.calls === 1), 'Expected one s3.list per warm transition');
  const beforeMissing = calls(f); win(f).location.hash = route('missing/').slice(1);
  await until(() => calls(f) > beforeMissing && doc(f).body.dataset.prefix === 'missing/' && doc(f).body.innerText.includes('No objects were found at this prefix'), 'missing folder empty state');
  assert(doc(f).body.innerText.includes('The folder may be empty or may no longer exist.') && !!anchor(f, ''), 'Missing folder recovery unavailable');
  line('PASS missing folder empty state and root recovery');
  const last = calls(f); win(f).location.hash = route('', '00000000-0000-4000-8000-000000000099').slice(1);
  await until(() => doc(f).body.innerText.includes('not available in this browser'), 'missing account explanation');
  assert(calls(f) === last && !child(f), 'Missing account fetched a listing');
  line('PASS missing account fallback, no additional list');
  f.src = '/?view=markdown#' + 'a'.repeat(32);
  await until(() => doc(f).querySelector('h1')?.textContent === 'Synthetic shared document', 'real Markdown dispatch and render');
  assert(!doc(f).querySelector('input[type=password]') && !calls(f), 'Markdown went through vault shell');
  line('PASS production Markdown share dispatcher and renderer; canned same-origin Markdown response');
}
run.onclick = async () => {
  run.disabled = true; main.replaceChildren(); report.textContent = ''; title.textContent = 'Folder URL checks — running';
  try { await scenario(); title.textContent = 'PASS — folder URL checks'; }
  catch (error) { title.textContent = 'FAIL — folder URL checks'; line(String(error)); }
  finally { run.disabled = false; }
};
export {};
