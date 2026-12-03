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
  const trigger = doc(f).querySelector<HTMLButtonElement>('button[aria-label="Import connection"]')!;
  const panel = doc(f).getElementById(trigger.getAttribute('aria-controls')!)!;
  for (const width of [390, 920]) {
    f.style.width = `${width}px`;
    await until(() => win(f).innerWidth === width, 'connections toolbar resize');
    trigger.click(); await until(() => !panel.hidden, 'import source choices');
    const bounds = panel.getBoundingClientRect();
    assert(bounds.left >= 0 && bounds.right <= width && bounds.width > 0, `Import choices clipped at ${width}px`);
    const galeon = panel.querySelectorAll('button')[1]!;
    galeon.focus();
    if (width === 390) {
      galeon.click(); await until(() => !!doc(f).querySelector('[role="dialog"] #galeon-import-title'), 'Galeon import dialog');
      doc(f).querySelector<HTMLButtonElement>('button[aria-label="Close import dialog"]')!.click();
    } else {
      galeon.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    }
    await until(() => panel.hidden && doc(f).activeElement === trigger, 'return focus to Import connection');
  }
  line('PASS import source chooser fits at 390px and 920px, opens Galeon import and restores keyboard focus');
  f.src = '/?view=markdown#' + 'a'.repeat(32);
  await until(() => doc(f).querySelector('h1')?.textContent === 'Synthetic shared document', 'real Markdown dispatch and render');
  assert(!doc(f).querySelector('input[type=password]') && !calls(f), 'Markdown went through vault shell');
  line('PASS production Markdown share dispatcher and renderer; canned same-origin Markdown response');
}
const autoToggle = (f: HTMLIFrameElement) => [...doc(f).querySelectorAll('button')].find(button =>
  /^(Pause auto-load|Auto-load)$/.test(button.textContent?.trim() ?? ''));
const loadMore = (f: HTMLIFrameElement) => doc(f).querySelector<HTMLButtonElement>('button[aria-label="Load more objects"]');
const pagingFixture = (f: HTMLIFrameElement) => (win(f) as unknown as { pagingFixture: {
  resolve(names: string[], next?: string): void; reject(): void; cached(key: string): Promise<number>;
} }).pagingFixture;

async function autoPagingScenario() {
  const url = `/?paging${route('paged/').slice(1)}`;
  const f = frame(url); f.style.width = '390px';
  await unlock(f);
  const nextCalls = () => Number(doc(f).body.dataset.nextCalls ?? 0);
  await until(() => loadMore(f)?.disabled === false && autoToggle(f)?.textContent === 'Pause auto-load', 'first automatic cursor');
  autoToggle(f)!.focus();
  await until(() => doc(f).hasFocus(), 'visible paging frame has focus');
  assert(nextCalls() === 0 && doc(f).body.innerText.includes('after 5 seconds'), 'Missing delay or explanation');
  for (const control of [loadMore(f)!, autoToggle(f)!]) {
    const rect = control.getBoundingClientRect();
    assert(rect.left >= 0 && rect.right <= 390, 'Pagination control clipped at 390px');
  }
  assert(doc(f).documentElement.scrollWidth <= 390, 'Pagination caused horizontal overflow');
  await sleep(300);
  assert(nextCalls() === 0, 'Next page was eager');
  await until(() => nextCalls() === 1, 'actual delayed automatic fetch');
  const { firstAt, nextAt } = doc(f).body.dataset;
  assert(Number(nextAt) - Number(firstAt) >= 4900, 'Automatic request did not wait approximately five seconds');
  const released = win(f).performance.now();
  pagingFixture(f).resolve(['gamma.txt'], 'cursor-2');
  await until(() => loadMore(f)?.disabled === false && doc(f).body.innerText.includes('3 loaded items'), 'committed second page');
  await until(() => nextCalls() === 2, 'automatic rearm after commit');
  assert(Number(doc(f).body.dataset.nextAt) - released >= 4900, 'Next cursor did not get a new delay');
  pagingFixture(f).reject();
  await until(() => loadMore(f)?.textContent === 'Retry loading more', 'automatic failure and retry');
  await sleep(5200);
  assert(nextCalls() === 2, 'Automatic failure retried without user action');
  autoToggle(f)!.click();
  await until(() => autoToggle(f)?.textContent === 'Auto-load', 'pause auto-load');
  loadMore(f)!.click();
  await until(() => nextCalls() === 3 && !!loadMore(f)?.disabled, 'explicit retry in manual mode');
  pagingFixture(f).resolve(['delta.txt']);
  await until(() => !loadMore(f) && doc(f).body.innerText.includes('4 loaded items'), 'manual retry committed');
  const old = doc(f);
  win(f).location.reload();
  await until(() => doc(f) !== old, 'paging reload');
  await unlock(f);
  await until(() => autoToggle(f)?.textContent === 'Auto-load', 'manual setting survives reload');
  assert(nextCalls() === 0, 'Manual mode started a continuation on reload');
  line('PASS 390px controls; real delayed automatic fetch and rearm, no automatic retry on failure, explicit retry, saved manual mode');
  f.remove();
}

async function pagingScenario() {
  const pagedUrl = `/?paging${route('paged/').slice(1)}`;
  const f = frame(pagedUrl); f.style.width = '390px';
  await unlock(f);
  const body = () => doc(f).body;
  const row = (name: string) => doc(f).querySelector<HTMLElement>(`[aria-selected][aria-label="${name}"]`);
  const more = () => loadMore(f);
  const fixture = () => pagingFixture(f);
  const setInput = (input: HTMLInputElement, value: string) => {
    Object.getOwnPropertyDescriptor(win(f).HTMLInputElement.prototype, 'value')!.set!.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  };
  await until(() => row('alpha.txt') && more() && !more()!.disabled, 'first partial page');
  assert(body().innerText.includes('Folder listing is incomplete.') && body().innerText.includes('2 loaded items'), 'Partial listing status missing');
  row('alpha.txt')!.click();
  await until(() => row('alpha.txt')?.getAttribute('aria-selected') === 'true', 'partial selection');
  assert(body().innerText.includes('1 selected'), 'Selection count missing');
  const filter = [...doc(f).querySelectorAll('button')].find(b => b.textContent?.trim() === 'Filters')!;
  filter.click();
  await until(() => doc(f).querySelector('#filter-min-size'), 'filter inputs mounted');
  const sizeInput = doc(f).querySelector<HTMLInputElement>('#filter-min-size')!;
  const bounds = sizeInput.getBoundingClientRect();
  assert(bounds.left >= 0 && bounds.right <= win(f).innerWidth, 'Filter input clipped on mobile');
  setInput(sizeInput, '1');
  await until(() => body().innerText.includes('No loaded objects match the current filters'), 'empty filtered partial listing');
  assert(!!more() && body().innerText.includes('Folder listing is incomplete.'), 'Filter hid partial-listing controls');
  doc(f).querySelector<HTMLButtonElement>('button[aria-label="Close filters"]')!.click();
  const clear = [...doc(f).querySelectorAll('button')].find(b => b.textContent?.trim() === 'Clear filters')!;
  clear.click(); await until(() => !!row('alpha.txt'), 'clear filter');
  const search = doc(f).querySelector<HTMLInputElement>('input[placeholder="Search objects…"]')!;
  setInput(search, 'absent');
  await until(() => body().innerText.includes('No cached objects match “absent”'), 'empty cached search');
  assert(body().innerText.includes('not the whole bucket') && !!more(), 'Empty search omitted cache scope or paging');
  setInput(search, ''); await until(() => !!row('alpha.txt'), 'clear search');
  assert(!body().innerText.includes('1 selected'), 'Search did not clear selection');
  const button = more()!; button.click(); button.click();
  await until(() => Number(body().dataset.nextCalls) === 1 && !!more()?.disabled, 'one pending page and disabled button');
  fixture().reject();
  await until(() => body().innerText.includes('Could not load more:') && more()?.textContent?.includes('Retry'), 'page failure retry');
  assert(!!row('alpha.txt') && !more()!.disabled, 'Failure lost page or blocked retry');
  more()!.click(); await until(() => Number(body().dataset.nextCalls) === 2 && !!more()?.disabled, 'retry pending');
  fixture().resolve(['gamma.txt']);
  await until(() => !!row('gamma.txt') && !more(), 'successful retry appended page');
  assert(!!row('alpha.txt') && body().innerText.includes('3 loaded items'), 'Append did not preserve first page');
  line('PASS partial selection, filter, empty cached search, disabled/deduplicated load and retry');
  f.remove();

  const g = frame(pagedUrl); await unlock(g);
  const gb = () => loadMore(g);
  await until(() => gb() && !gb()!.disabled, 'second partial listing'); gb()!.click();
  await until(() => Number(doc(g).body.dataset.nextCalls) === 1, 'late page pending');
  win(g).location.hash = route('other/').slice(1);
  await until(() => doc(g).body.dataset.prefix === 'other/' && !!doc(g).querySelector('[aria-label="elsewhere.txt"]'), 'local navigation');
  const control = pagingFixture(g);
  control.resolve(['late.txt']); await sleep(300);
  assert(!(await control.cached('paged/late.txt')) && !doc(g).body.innerText.includes('late.txt'), 'Cancelled page committed after navigation');
  line('PASS local navigation cancels a pending page and ignores its late response');
  g.remove();
}
run.onclick = async () => {
  run.disabled = true; main.replaceChildren(); report.textContent = ''; title.textContent = 'Folder URL checks — running';
  const preferenceKey = 'galiot.folder-auto-load';
  const preference = localStorage.getItem(preferenceKey);
  try {
    localStorage.removeItem(preferenceKey);
    await scenario(); await autoPagingScenario(); await pagingScenario();
    title.textContent = 'PASS — folder URL checks';
  } catch (error) { title.textContent = 'FAIL — folder URL checks'; line(String(error)); }
  finally {
    if (preference === null) localStorage.removeItem(preferenceKey);
    else localStorage.setItem(preferenceKey, preference);
    run.disabled = false;
  }
};
export {};
