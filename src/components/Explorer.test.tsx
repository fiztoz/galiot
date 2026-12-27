import { expect, spyOn, test } from 'bun:test';
import { EditorView } from '@codemirror/view';
import { PGlite } from '@electric-sql/pglite';
import { live } from '@electric-sql/pglite/live';
import { pg_trgm } from '@electric-sql/pglite/contrib/pg_trgm';
import { PGliteProvider } from '@electric-sql/pglite-react';
import { Window } from 'happy-dom';
import { act } from 'react';
import type { AppDB, ConnectionRow } from '../db/client';
import { runMigrations } from '../db/migrations';
import { loadListing, loadNextListingPage } from '../db/objects';
import type { ListObjectsResult } from '../s3/client';
import { transferManager } from '../transfer/manager';
import type { TransferEvent } from '../transfer/protocol';
import { vaultService } from '../vault/vaultService';
import { Explorer } from './Explorer';

function page(next?: string, key = 'shared.txt'): ListObjectsResult {
  return {
    objects: [{ key, size: 1, lastModified: '2025-01-01', eTag: '', storageClass: null }],
    prefixes: [], isTruncated: !!next, nextContinuationToken: next,
  };
}

async function withExplorer(run: (fixture: {
  db: PGlite; app: AppDB; profile: ConnectionRow; container: HTMLElement;
  render: (profile: ConnectionRow, routePrefix?: string) => Promise<void>;
  until: (ready: () => boolean) => Promise<void>;
  button: (label: string) => HTMLButtonElement | undefined;
}) => Promise<void>) {
  const db = await PGlite.create({ extensions: { pg_trgm, live } });
  const app = db as unknown as AppDB;
  const window = new Window({ url: 'https://example.com' });
  const globals = { window, document: window.document, navigator: window.navigator,
    ResizeObserver: window.ResizeObserver, MutationObserver: window.MutationObserver,
    HTMLElement: window.HTMLElement, Node: window.Node, Window: window.Window,
    getComputedStyle: window.getComputedStyle.bind(window), IS_REACT_ACT_ENVIRONMENT: true };
  const previous = Object.getOwnPropertyDescriptors(globalThis);
  for (const [key, value] of Object.entries(globals)) {
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
  }
  const original = vaultService.call;
  const { createRoot } = await import('react-dom/client');
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  const until = async (ready: () => boolean) => {
    for (let i = 0; i < 100 && !ready(); i++) await act(async () => { await Bun.sleep(10); }); // poll interval: returns once ready() holds
    expect(ready()).toBe(true);
  };
  try {
    await runMigrations(db);
    const profile = (await db.query<ConnectionRow>(`INSERT INTO profiles
      (id, name, protocol, endpoint, region, bucket, encrypted_credentials)
      VALUES ($1, 'Test', 's3', 'https://s3.example.com', 'us-east-1', 'archive', '{}') RETURNING *`,
    [crypto.randomUUID()])).rows[0]!;
    await run({ db, app, profile, container, until,
      button: label => [...container.querySelectorAll('button')].find(button =>
        button.getAttribute('aria-label') === label || button.textContent?.trim() === label),
      render: async (current, routePrefix) => act(async () => root.render(<PGliteProvider db={app}>
        <Explorer db={app} profile={current} routePrefix={routePrefix} onBack={() => {}} />
      </PGliteProvider>)),
    });
  } finally {
    await act(async () => root.unmount());
    vaultService.call = original;
    for (const key of Object.keys(globals)) {
      if (previous[key]) Object.defineProperty(globalThis, key, previous[key]);
      else Reflect.deleteProperty(globalThis, key);
    }
    await window.happyDOM.close();
    await db.close();
  }
}

test('repointing the same connection and bucket dismisses the old delete confirmation and selection', async () => {
  await withExplorer(async ({ db, profile, render, until, container, button }) => {
    const deletes: string[] = [];
    const endpoints: string[] = [];
    vaultService.call = (async (op: string, args: { profile: { endpoint: string } }) => {
      if (op === 's3.list') { endpoints.push(args.profile.endpoint); return page(); }
      if (op === 's3.head') return {};
      if (op === 's3.delete') { deletes.push(args.profile.endpoint); return { deleted: ['shared.txt'], errors: [] }; }
      throw new Error(`Unexpected operation: ${op}`);
    }) as typeof vaultService.call;
    await render(profile);
    await until(() => container.textContent!.includes('1 loaded item'));
    await act(async () => container.querySelector<HTMLInputElement>('input[aria-label="Select all objects in view"]')!.click());
    await act(async () => button('Delete…')!.click());
    await until(() => button('Delete 1 object')?.disabled === false);
    const oldConfirm = button('Delete 1 object')!;

    const replacement = (await db.query<ConnectionRow>(`UPDATE profiles
      SET endpoint = 'https://replacement.example.com' WHERE id = $1 RETURNING *`, [profile.id])).rows[0]!;
    await render(replacement);
    await until(() => endpoints.includes(replacement.endpoint) && container.textContent!.includes('1 loaded item'));
    expect(container.querySelector('[role="alertdialog"]') === null).toBe(true);
    expect(button('Delete…')).toBeUndefined();
    await act(async () => oldConfirm.click());
    expect(deletes).toEqual([]);
    await act(async () => container.querySelector<HTMLInputElement>('input[aria-label="Select all objects in view"]')!.click());
    await act(async () => button('Delete…')!.click());
    await until(() => button('Delete 1 object')?.disabled === false);
    await act(async () => button('Delete 1 object')!.click());
    await until(() => deletes.length === 1);
    expect(deletes).toEqual([replacement.endpoint]);
  });
});

test('a peer credential edit invalidates a delete awaiting its object-lock check', async () => {
  await withExplorer(async ({ db, profile, render, until, container, button }) => {
    const lockCheck = Promise.withResolvers<Record<string, never>>();
    let heads = 0;
    let lists = 0;
    let deletes = 0;
    let headReleased = false;
    vaultService.call = (async (op: string) => {
      if (op === 's3.list') { lists++; return page(); }
      if (op === 's3.head') { heads++; return lockCheck.promise.then(meta => { headReleased = true; return meta; }); }
      if (op === 's3.delete') { deletes++; return { deleted: ['shared.txt'], errors: [] }; }
      throw new Error(`Unexpected operation: ${op}`);
    }) as typeof vaultService.call;
    await render(profile);
    await until(() => container.textContent!.includes('1 loaded item'));
    await act(async () => container.querySelector<HTMLInputElement>('input[aria-label="Select all objects in view"]')!.click());
    await act(async () => button('Delete…')!.click());
    await until(() => button('Delete 1 object')?.disabled === false);
    await act(async () => button('Delete 1 object')!.click());
    await until(() => heads === 1);

    // The parent's profile projection and timestamp are deliberately unchanged.
    await act(async () => {
      await db.query('UPDATE profiles SET encrypted_credentials = $2 WHERE id = $1',
        [profile.id, JSON.stringify({ iv: 'peer-iv', ciphertext: 'peer-sealed' })]);
    });
    await until(() => lists === 2 && container.querySelector('[role="alertdialog"]') === null);
    await act(async () => { lockCheck.resolve({}); });
    await until(() => headReleased);
    // Negative assertion: there is no event to wait for when nothing happens, so give a late delete
    // a generous 100 ms (5x the old window) after the held check has been consumed.
    await act(async () => { await Bun.sleep(100); });
    expect(deletes).toBe(0);
    expect(button('Delete…')).toBeUndefined();
  });
});

test('a peer rename preserves a dirty editor and its obsolete snapshot cannot save', async () => {
  await withExplorer(async ({ db, profile, render, until, container, button }) => {
    let writes = 0;
    vaultService.call = (async (op: string) => {
      if (op === 's3.list') return page();
      if (op === 's3.getText') return { text: 'original', contentType: 'text/plain', eTag: '"read"', conditionalPut: true };
      if (op === 's3.putText') { writes++; return { eTag: '"saved"' }; }
      throw new Error(`Unexpected operation: ${op}`);
    }) as typeof vaultService.call;
    await render(profile);
    await until(() => container.textContent!.includes('1 loaded item'));
    await act(async () => container.querySelector<HTMLInputElement>('input[aria-label="Select all objects in view"]')!.click());
    await act(async () => button('Open')!.click());
    const draft = () => EditorView.findFromDOM(container.querySelector('.cm-editor')!)!;
    await until(() => !!container.querySelector('.cm-editor'));
    await act(async () => draft().dispatch({ changes: { from: 0, to: 8, insert: 'dirty draft' } }));

    // Leave the parent projection and timestamp untouched, as in a peer edit.
    await act(async () => {
      await db.query("UPDATE profiles SET name = 'Renamed' WHERE id = $1", [profile.id]);
    });
    await until(() => container.textContent!.includes('0 loaded items'));
    expect(draft().state.sliceDoc()).toBe('dirty draft');
    await act(async () => button('Save & upload')!.click());
    await until(() => container.textContent!.includes('changed in another tab'));
    expect(writes).toBe(0);
    expect(draft().state.sliceDoc()).toBe('dirty draft');

    // Recovery: a new editor bound to the current revision carries the draft.
    // The obsolete snapshot is replaced and never writes.
    const obsolete = container.querySelector('.cm-editor');
    await act(async () => button('Reopen with this draft')!.click());
    await until(() => {
      const editor = container.querySelector('.cm-editor');
      return !!editor && editor !== obsolete && EditorView.findFromDOM(editor as HTMLElement)?.state.sliceDoc() === 'dirty draft';
    });
    expect(writes).toBe(0);
    expect(container.textContent).toContain('unsaved changes');
    expect(container.textContent).not.toContain('changed in another tab');
    await until(() => button('Save & upload')?.disabled === false);
    await act(async () => button('Save & upload')!.click());
    await until(() => writes === 1);
    await until(() => container.textContent!.includes('Changes uploaded.'));
    expect(writes).toBe(1);

    await act(async () => draft().dispatch({ changes: { from: 0, to: 11, insert: 'another draft' } }));
    await act(async () => button('Close editor')!.click());
    await act(async () => button('Discard')!.click());
    await until(() => container.textContent!.includes('1 loaded item'));
    expect(container.querySelector('.cm-editor')).toBeNull();
  });
});

test('offline listing and bucket search include cache-only rows', async () => {
  await withExplorer(async ({ db, profile, render, until, container }) => {
    await db.query(`INSERT INTO objects_cache (profile_id, bucket, prefix, key, filename, is_dir, size)
      VALUES ($1, $2, '', 'root.txt', 'root.txt', false, 1),
             ($1, $2, 'folder/', 'folder/harvested.txt', 'harvested.txt', false, 1)`, [profile.id, profile.bucket]);
    vaultService.call = (async () => { throw new Error('Offline listing'); }) as typeof vaultService.call;
    await render(profile);
    await until(() => container.textContent!.includes('1 loaded item'));
    expect(container.textContent).not.toContain('harvested.txt');
    const search = container.querySelector<HTMLInputElement>('input[placeholder="Search objects…"]')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(Object.getPrototypeOf(search), 'value')!.set!.call(search, 'harvested');
      search.dispatchEvent(new window.Event('input', { bubbles: true }));
    });
    await until(() => container.textContent!.includes('1 cached result'));
  });
});

test('an offline refresh after a rename keeps partial cache visibly incomplete without offering its stale cursor', async () => {
  await withExplorer(async ({ db, profile, render, until, container, button }) => {
    vaultService.call = (async () => page('next')) as typeof vaultService.call;
    await render(profile);
    await until(() => button('Load more objects')?.disabled === false);
    vaultService.call = (async () => { throw new Error('Offline listing'); }) as typeof vaultService.call;
    await act(async () => { await db.query("UPDATE profiles SET name = 'Renamed' WHERE id = $1", [profile.id]); });
    await until(() => container.textContent!.includes('Cached listing is incomplete'));
    expect(button('Load more objects')).toBeUndefined();
    expect(container.textContent).toContain('1 loaded item');
  });
});

test('opening a cached partial folder with a failed refresh never offers its old cursor', async () => {
  await withExplorer(async ({ app, profile, render, until, container, button }) => {
    vaultService.call = (async () => page('old-cursor')) as typeof vaultService.call;
    await loadListing(app, profile, '');
    vaultService.call = (async () => { throw new Error('Offline listing'); }) as typeof vaultService.call;
    await render(profile);
    await until(() => container.textContent!.includes('Cached listing is incomplete. Refresh to load more.'));
    expect(button('Load more objects')).toBeUndefined();
    expect(container.textContent).toContain('1 loaded item');
  });
});

test('folder auto-load waits per committed cursor, resets on suspension and stops after a failure', async () => {
  await withExplorer(async ({ profile, render, until, container, button }) => {
    let now = 0, timerId = 0;
    const timers = new Map<number, { due: number; run: () => void }>();
    const nativeSet = window.setTimeout.bind(window);
    const nativeClear = window.clearTimeout.bind(window);
    const setTimeout = (handler: TimerHandler, delay?: number, ...args: unknown[]) => {
      if (delay !== 5000 || typeof handler !== 'function') return nativeSet(handler, delay, ...args);
      const id = --timerId;
      timers.set(id, { due: now + delay, run: () => handler(...args) });
      return id;
    };
    const clearTimeout = (id?: number) => { if (id !== undefined && id < 0) timers.delete(id); else nativeClear(id); };
    Object.defineProperty(window, 'setTimeout', { configurable: true, value: setTimeout });
    Object.defineProperty(window, 'clearTimeout', { configurable: true, value: clearTimeout });
    const advance = async (ms: number) => act(async () => {
      now += ms;
      for (const [id, task] of timers) if (task.due <= now) { timers.delete(id); task.run(); }
    });
    let visible = true, focused = true, online = true;
    const network = Object.assign(new window.EventTarget(), { saveData: false });
    Object.defineProperty(document, 'visibilityState', { get: () => visible ? 'visible' : 'hidden' });
    Object.defineProperty(document, 'hasFocus', { value: () => focused });
    Object.defineProperty(window.navigator, 'onLine', { get: () => online });
    Object.defineProperty(window.navigator, 'connection', { value: network });
    const connectionChange = () => network.dispatchEvent(new window.Event('change'));
    const visibilityChange = () => document.dispatchEvent(new window.Event('visibilitychange'));
    const windowEvent = (name: string) => window.dispatchEvent(new window.Event(name));
    const tokens: string[] = [];
    const pending = Promise.withResolvers<ListObjectsResult>();
    vaultService.call = (async (op: string, args: { continuationToken?: string }) => {
      expect(op).toBe('s3.list');
      if (!args.continuationToken) return page('first');
      tokens.push(args.continuationToken);
      if (tokens.length === 1) return pending.promise;
      if (tokens.length === 2) throw new Error('Provider rejected cursor');
      return page(undefined, 'last.txt');
    }) as typeof vaultService.call;
    try {
      await render(profile);
      await until(() => timers.size === 1);
      await advance(4900);
      visible = false; visibilityChange();
      await advance(5000);
      focused = false; windowEvent('blur');
      visible = true; visibilityChange();
      await advance(5000);
      online = false; windowEvent('offline');
      focused = true; windowEvent('focus');
      await advance(5000);
      network.saveData = true; connectionChange();
      online = true; windowEvent('online');
      await advance(5000);
      expect(tokens).toEqual([]);
      network.saveData = false; connectionChange();
      await advance(4500);
      await act(async () => window.dispatchEvent(new window.KeyboardEvent('keydown', { key: '?' })));
      await until(() => !!button('Close dialog'));
      await advance(5000);
      expect(tokens).toEqual([]);
      await act(async () => button('Close dialog')!.click());
      await advance(4000);
      // An unrelated render must not reset the remaining second.
      await render(profile);
      await advance(999);
      expect(tokens).toEqual([]);
      const more = button('Load more objects')!;
      await advance(1);
      await act(async () => { more.click(); more.click(); });
      await until(() => more.disabled && tokens.length === 1);
      await advance(5000);
      expect(tokens).toEqual(['first']);
      await act(async () => pending.resolve(page('second', 'other.txt')));
      await until(() => timers.size === 1 && !more.disabled);
      await advance(4999);
      expect(tokens).toEqual(['first']);
      await advance(1);
      await until(() => more.textContent === 'Retry loading more');
      await advance(10000);
      expect(tokens).toEqual(['first', 'second']);
      await act(async () => more.click());
      await until(() => container.textContent!.includes('3 loaded items'));
      expect(tokens).toEqual(['first', 'second', 'second']);
    } finally {
      Object.defineProperty(window, 'setTimeout', { configurable: true, value: nativeSet });
      Object.defineProperty(window, 'clearTimeout', { configurable: true, value: nativeClear });
    }
  });
});

test('a preference change in another tab pauses and resumes the mounted workspace', async () => {
  await withExplorer(async ({ profile, render, until, button }) => {
    vaultService.call = (async () => page('next')) as typeof vaultService.call;
    await render(profile);
    await until(() => !!button('Pause auto-load'));
    for (const [value, label] of [['manual', 'Auto-load'], ['auto', 'Pause auto-load']] as const) {
      await act(async () => {
        window.localStorage.setItem('galiot.folder-auto-load', value);
        window.dispatchEvent(Object.assign(new window.Event('storage'), { key: 'galiot.folder-auto-load' }));
      });
      await until(() => !!button(label));
    }
  });
});

test('manual page preference survives folder remounts', async () => {
  await withExplorer(async ({ profile, render, until, button }) => {
    vaultService.call = (async () => page('next')) as typeof vaultService.call;
    await render(profile);
    await until(() => !!button('Pause auto-load'));
    await act(async () => button('Pause auto-load')!.click());
    await render(profile, 'next-folder/');
    await until(() => !!button('Auto-load'));
    expect(window.localStorage.getItem('galiot.folder-auto-load')).toBe('manual');
  });
});

test('blocked storage still allows pausing across folders for the current document', async () => {
  await withExplorer(async ({ profile, render, until, button }) => {
    const storage = window.localStorage;
    Object.defineProperty(window, 'localStorage', { configurable: true, get: () => { throw new DOMException('Blocked', 'SecurityError'); } });
    vaultService.call = (async () => page('next')) as typeof vaultService.call;
    try {
      await render(profile);
      await until(() => !!button('Pause auto-load'));
      await act(async () => button('Pause auto-load')!.click());
      await render(profile, 'next-folder/');
      await until(() => !!button('Auto-load'));
    } finally {
      Object.defineProperty(window, 'localStorage', { configurable: true, value: storage });
      // Clear the in-memory fallback through the normal control.
      await act(async () => button('Auto-load')?.click());
    }
  });
});

test('a peer refresh drops implicit off-page selection without replacing an open delete plan', async () => {
  await withExplorer(async ({ app, profile, render, until, container, button }) => {
    let firstPage = page('next');
    const deletes: string[][] = [];
    vaultService.call = (async (op: string, args: { continuationToken?: string; keys: string[] }) => {
      if (op === 's3.list') return args.continuationToken ? page(undefined, 'off-page.txt') : firstPage;
      if (op === 's3.head') return {};
      if (op === 's3.delete') { deletes.push(args.keys); return { deleted: args.keys, errors: [] }; }
      throw new Error(`Unexpected operation: ${op}`);
    }) as typeof vaultService.call;
    const selectAll = () => container.querySelector<HTMLInputElement>('input[aria-label="Select all objects in view"]')!.click();
    await render(profile);
    await until(() => button('Load more objects')?.disabled === false);
    await act(async () => button('Load more objects')!.click());
    await until(() => container.textContent!.includes('2 loaded items'));
    await act(async () => selectAll());
    expect(container.textContent).toContain('2 selected');

    await act(async () => { await loadListing(app, profile, ''); });
    await until(() => container.textContent!.includes('1 loaded item') && !button('Delete…'));
    await act(async () => selectAll());
    await act(async () => button('Delete…')!.click());
    await until(() => button('Delete 1 object')?.disabled === false);

    firstPage = page(undefined, 'replacement.txt');
    await act(async () => { await loadListing(app, profile, ''); });
    await until(() => !button('Load more objects') && !button('Delete…'));
    await act(async () => button('Delete 1 object')!.click());
    await until(() => deletes.length === 1);
    expect(deletes).toEqual([['shared.txt']]);
  });
});

function classedPage(): ListObjectsResult {
  const object = (key: string, size: number, storageClass: string) =>
    ({ key, size, lastModified: '2025-01-01', eTag: '', storageClass });
  return {
    objects: [object('a.txt', 100, 'STANDARD'), object('b.txt', 200, 'GLACIER'), object('c.txt', 300, 'STANDARD')],
    prefixes: [], isTruncated: false,
  };
}

test('changing a filter drops a selection that includes rows the filter now hides', async () => {
  await withExplorer(async ({ profile, render, until, container, button }) => {
    vaultService.call = (async (op: string) => {
      if (op === 's3.list') return classedPage();
      throw new Error(`Unexpected operation: ${op}`);
    }) as typeof vaultService.call;
    await render(profile);
    await until(() => container.textContent!.includes('3 loaded items'));
    await act(async () => container.querySelector<HTMLInputElement>('input[aria-label="Select all objects in view"]')!.click());
    expect(container.textContent).toContain('3 selected');

    await act(async () => button('Filters')!.click());
    await act(async () => container.querySelector<HTMLButtonElement>('#filter-storage-class')!.click());
    const glacier = [...container.querySelectorAll<HTMLElement>('[role="option"]')].find(option => option.textContent === 'GLACIER')!;
    await act(async () => glacier.click());
    await until(() => container.textContent!.includes('1 loaded item'));
    expect(container.textContent).not.toContain('selected');
    expect(button('Clear selection')).toBeUndefined();
  });
});

test('a lasso after a density toggle uses the new row height', async () => {
  await withExplorer(async ({ profile, render, until, container, button }) => {
    vaultService.call = (async (op: string) => {
      if (op === 's3.list') return classedPage();
      throw new Error(`Unexpected operation: ${op}`);
    }) as typeof vaultService.call;
    await render(profile);
    await until(() => container.textContent!.includes('3 loaded items'));
    await act(async () => button('Toggle compact rows')!.click());
    expect(button('Toggle compact rows')!.getAttribute('aria-pressed')).toBe('true');

    // happy-dom reports a zero rect and no scroll offset, so clientY is the offset in the list.
    // Compact rows are 28px: 60..70 lies in the third row (c.txt, 300 B). At the stale
    // 36px height it would pick the second row (b.txt, 200 B).
    const scroller = container.querySelector('[role="grid"]')!.parentElement!;
    const fire = (type: string, clientY: number) => act(async () => {
      scroller.dispatchEvent(new window.MouseEvent(type, { bubbles: true, button: 0, clientX: 10, clientY }) as unknown as Event);
    });
    await fire('mousedown', 60);
    await fire('mousemove', 65);
    await fire('mouseup', 70);
    await until(() => container.textContent!.includes('1 selected'));
    expect(container.textContent).toContain('300 B');
    expect(container.textContent).not.toContain('200 B');
  });
});

test('a failed append that races with a peer completing the listing leaves no retry banner', async () => {
  await withExplorer(async ({ app, profile, render, until, container, button }) => {
    const pending = Promise.withResolvers<ListObjectsResult>();
    let appends = 0;
    let rejected = false;
    vaultService.call = (async (op: string, args: { continuationToken?: string }) => {
      expect(op).toBe('s3.list');
      if (!args.continuationToken) return page('next');
      return ++appends === 1 ? pending.promise.catch(error => { rejected = true; throw error; }) : page();
    }) as typeof vaultService.call;
    await render(profile);
    await until(() => button('Load more objects')?.disabled === false);
    await act(async () => button('Load more objects')!.click());
    await until(() => appends === 1);
    await act(async () => { await loadNextListingPage(app, profile, ''); });
    await until(() => !button('Load more objects'));
    await act(async () => { pending.reject(new Error('Provider rejected cursor')); });
    await until(() => rejected);
    // Negative assertion: no banner may appear. Wait a generous 100 ms (5x the old window) after the
    // rejection has been delivered, since there is no event to poll for when nothing is rendered.
    await act(async () => { await Bun.sleep(100); });
    expect(container.textContent).not.toContain('listing is incomplete');
    expect(container.textContent).not.toContain('Could not load more');
  });
});

test('a retry belongs to its listing generation and provider cursor errors are not described as a cap', async () => {
  await withExplorer(async ({ db, app, profile, render, until, container, button }) => {
    let firstPage = page('next');
    vaultService.call = (async (op: string, args: { continuationToken?: string }) => {
      expect(op).toBe('s3.list');
      if (args.continuationToken) throw new Error('Temporary append failure');
      return firstPage;
    }) as typeof vaultService.call;
    await render(profile);
    await until(() => button('Load more objects')?.disabled === false);
    await act(async () => button('Load more objects')!.click());
    await until(() => button('Load more objects')?.textContent === 'Retry loading more');
    expect(container.textContent).toContain('Could not load more');

    await act(async () => { await loadListing(app, profile, ''); });
    await until(() => button('Load more objects')?.textContent === 'Load more');
    expect(container.textContent).not.toContain('Could not load more');

    firstPage = { ...page(), isTruncated: true };
    await act(async () => { await loadListing(app, profile, ''); });
    await until(() => container.textContent!.includes('invalid continuation token'));
    expect(button('Load more objects')).toBeUndefined();
    expect(container.textContent).not.toContain('listing limit reached');

    await act(async () => { await db.exec('UPDATE listing_pages SET malformed = FALSE'); });
    await until(() => container.textContent!.includes('listing limit reached'));
    expect(container.textContent).not.toContain('invalid continuation token');
  });
});

function fiveFiles(): ListObjectsResult {
  return {
    objects: Array.from({ length: 5 }, (_, i) => ({
      key: `file-${i}.txt`, size: 1, lastModified: '2025-01-01', eTag: '', storageClass: null,
    })),
    prefixes: [], isTruncated: false,
  };
}

/** Queues five downloads, holding the second enqueue until `release` so the test can act mid-loop. */
async function startBulkDownload(
  { render, profile, until, container, button }: Parameters<Parameters<typeof withExplorer>[0]>[0],
) {
  const gate = Promise.withResolvers<void>();
  let enqueued = 0;
  let calls = 0;
  vaultService.call = (async (op: string) => {
    if (op === 's3.list') return fiveFiles();
    throw new Error(`Unexpected operation: ${op}`);
  }) as typeof vaultService.call;
  // Mirrors the real batch: a throwing `beforeEach` stops it and reports the rest as failed.
  const spy = spyOn(transferManager, 'enqueueDownloads').mockImplementation(async (_profile, items, options) => {
    const queued: string[] = [];
    const failed: { key: string; error: string }[] = [];
    for (const [index, item] of items.entries()) {
      try {
        await options?.beforeEach?.(item);
      } catch (error) {
        for (const rest of items.slice(index)) failed.push({ key: rest.key, error: error instanceof Error ? error.message : String(error) });
        break;
      }
      if (++calls === 2) await gate.promise;
      enqueued++;
      queued.push(crypto.randomUUID());
    }
    return { queued, failed };
  });
  await render(profile);
  await until(() => container.textContent!.includes('5 loaded items'));
  await act(async () => container.querySelector<HTMLInputElement>('input[aria-label="Select all objects in view"]')!.click());
  await act(async () => button('Download')!.click());
  await until(() => calls === 2);
  return { spy, release: () => gate.resolve(), enqueued: () => enqueued };
}

test('navigating away keeps queueing a bulk download and reports it afterwards', async () => {
  await withExplorer(async fixture => {
    const { render, profile, until, container } = fixture;
    const { spy, release, enqueued } = await startBulkDownload(fixture);
    try {
      await render(profile, 'sub/');
      await until(() => container.textContent!.includes('5 loaded items'));
      release();
      await until(() => enqueued() === 5);
      await until(() => container.textContent!.includes('Queued 5 downloads'));
      expect(enqueued()).toBe(5);
      expect(spy).toHaveBeenCalledTimes(1);
    } finally { release(); spy.mockRestore(); }
  });
});

test('a connection edit mid-loop stops the bulk download and reports how many were queued', async () => {
  await withExplorer(async fixture => {
    const { db, render, profile, until, container } = fixture;
    const { spy, release, enqueued } = await startBulkDownload(fixture);
    try {
      await db.query(`UPDATE profiles SET endpoint = 'https://replacement.example.com' WHERE id = $1`, [profile.id]);
      await render(profile, 'sub/');
      await until(() => container.textContent!.includes('5 loaded items'));
      release();
      await until(() => container.textContent!.includes('Queued 2 of 5 downloads. The rest were not queued'));
      expect(enqueued()).toBe(2);
      expect(spy).toHaveBeenCalledTimes(1);
    } finally { release(); spy.mockRestore(); }
  });
});

test('a finished upload into a folder with two pages loaded keeps both pages and the selection', async () => {
  await withExplorer(async ({ profile, render, until, container, button }) => {
    let listener: ((event: TransferEvent) => void) | undefined;
    const subscribe = spyOn(transferManager, 'subscribe').mockImplementation(fn => { listener = fn; return () => { listener = undefined; }; });
    try {
      const lists: (string | undefined)[] = [];
      const heads: string[] = [];
      vaultService.call = (async (op: string, args: { continuationToken?: string; key?: string }) => {
        if (op === 's3.list') {
          lists.push(args.continuationToken);
          return args.continuationToken ? page(undefined, 'second.txt') : page('next', 'first.txt');
        }
        if (op === 's3.head') {
          heads.push(args.key!);
          return { contentLength: 5, eTag: '"abc"', lastModified: 'Wed, 21 Oct 2015 07:28:00 GMT', storageClass: null };
        }
        throw new Error(`Unexpected operation: ${op}`);
      }) as typeof vaultService.call;
      await render(profile);
      await until(() => !!button('Load more objects'));
      await act(async () => button('Load more objects')!.click());
      await until(() => container.textContent!.includes('2 loaded items'));
      await act(async () => container.querySelector<HTMLInputElement>('input[aria-label="Select all objects in view"]')!.click());
      await until(() => container.textContent!.includes('2 selected'));
      expect(lists).toEqual([undefined, 'next']);

      await act(async () => listener?.({ type: 'done', taskId: 't', totalBytes: 5,
        upload: { profileId: profile.id, bucket: profile.bucket, key: 'fresh.txt' } }));
      await until(() => container.textContent!.includes('3 loaded items'));
      expect(heads).toEqual(['fresh.txt']);
      expect(lists).toEqual([undefined, 'next']);
      // The rows are virtualized, so check the totals: 1 + 1 + 5 bytes in three rows.
      expect(container.textContent).toContain('3 loaded items · 7 B');
      expect(container.textContent).toContain('2 selected');
    } finally {
      subscribe.mockRestore();
    }
  });
});

test('a burst of more than 20 uploads into a paged folder falls back to one refresh', async () => {
  await withExplorer(async ({ profile, render, until, container, button }) => {
    let listener: ((event: TransferEvent) => void) | undefined;
    const subscribe = spyOn(transferManager, 'subscribe').mockImplementation(fn => { listener = fn; return () => { listener = undefined; }; });
    try {
      const lists: (string | undefined)[] = [];
      const heads: string[] = [];
      vaultService.call = (async (op: string, args: { continuationToken?: string; key?: string }) => {
        if (op === 's3.list') {
          lists.push(args.continuationToken);
          return args.continuationToken ? page(undefined, 'second.txt') : page('next', 'first.txt');
        }
        if (op === 's3.head') {
          heads.push(args.key!);
          return { contentLength: 5, eTag: '"abc"', lastModified: 'Wed, 21 Oct 2015 07:28:00 GMT', storageClass: null };
        }
        throw new Error(`Unexpected operation: ${op}`);
      }) as typeof vaultService.call;
      await render(profile);
      await until(() => !!button('Load more objects'));
      await act(async () => button('Load more objects')!.click());
      await until(() => container.textContent!.includes('2 loaded items'));
      expect(lists).toEqual([undefined, 'next']);

      await act(async () => {
        for (let i = 0; i < 25; i++) {
          listener?.({ type: 'done', taskId: `t${i}`, totalBytes: 5,
            upload: { profileId: profile.id, bucket: profile.bucket, key: `burst-${i}.txt` } });
        }
      });
      await until(() => lists.length === 3);
      // The refresh starts again at page one and settles without an error.
      await until(() => container.textContent!.includes('1 loaded item') && !!button('Load more objects'));
      await act(async () => { await Bun.sleep(50); });
      expect(lists).toEqual([undefined, 'next', undefined]);
      expect(heads.length).toBeLessThanOrEqual(20);
      expect(container.querySelector('[role="alert"]')).toBeNull();
    } finally {
      subscribe.mockRestore();
    }
  });
});

// Characterization tests for the selection, paging and bulk-action seams of FolderWorkspace.
type Fixture = Parameters<Parameters<typeof withExplorer>[0]>[0];

const selectAll = (container: HTMLElement) =>
  act(async () => container.querySelector<HTMLInputElement>('input[aria-label="Select all objects in view"]')!.click());

test('a search drops the selection and narrows the rows', async () => {
  await withExplorer(async ({ profile, render, until, container }) => {
    vaultService.call = (async (op: string) => {
      if (op === 's3.list') return classedPage();
      throw new Error(`Unexpected operation: ${op}`);
    }) as typeof vaultService.call;
    await render(profile);
    await until(() => container.textContent!.includes('3 loaded items'));
    await selectAll(container);
    expect(container.textContent).toContain('3 selected');

    const input = container.querySelector<HTMLInputElement>('input[placeholder="Search objects…"]')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')!.set!.call(input, 'b.txt');
      input.dispatchEvent(new window.Event('input', { bubbles: true }) as unknown as Event);
    });
    await until(() => container.textContent!.includes('1 cached result'));
    expect(container.textContent).not.toContain('selected');
  });
});

test('Load more appends the next page and a manual refresh restarts at the first page', async () => {
  await withExplorer(async ({ profile, render, until, container, button }) => {
    const lists: (string | undefined)[] = [];
    vaultService.call = (async (op: string, args: { continuationToken?: string }) => {
      expect(op).toBe('s3.list');
      lists.push(args.continuationToken);
      return args.continuationToken ? page(undefined, 'second.txt') : page('next', 'first.txt');
    }) as typeof vaultService.call;
    await render(profile);
    await until(() => button('Load more objects')?.disabled === false);
    await act(async () => button('Load more objects')!.click());
    await until(() => container.textContent!.includes('2 loaded items'));
    expect(lists).toEqual([undefined, 'next']);
    expect(button('Load more objects')).toBeUndefined();

    await selectAll(container);
    expect(container.textContent).toContain('2 selected');
    await until(() => button('Refresh listing')?.disabled === false);
    await act(async () => button('Refresh listing')!.click());
    await until(() => lists.length === 3 && container.textContent!.includes('1 loaded item') && !!button('Load more objects'));
    expect(lists).toEqual([undefined, 'next', undefined]);
    expect(container.textContent).not.toContain('selected');
  });
});

test('a lasso selects the rows it spans and a ctrl lasso adds to the selection', async () => {
  await withExplorer(async ({ profile, render, until, container }) => {
    vaultService.call = (async (op: string) => {
      if (op === 's3.list') return classedPage();
      throw new Error(`Unexpected operation: ${op}`);
    }) as typeof vaultService.call;
    await render(profile);
    await until(() => container.textContent!.includes('3 loaded items'));

    // happy-dom reports a zero rect and no scroll offset, so clientY is the offset in the list.
    // Comfortable rows are 36px tall: 0-35 a.txt, 36-71 b.txt, 72-107 c.txt.
    const scroller = container.querySelector('[role="grid"]')!.parentElement!;
    const lasso = async (from: number, to: number, ctrlKey = false) => {
      const fire = (type: string, clientY: number) => act(async () => {
        scroller.dispatchEvent(new window.MouseEvent(type, { bubbles: true, button: 0, clientX: 10, clientY, ctrlKey }) as unknown as Event);
      });
      await fire('mousedown', from);
      await fire('mousemove', (from + to) / 2);
      await fire('mouseup', to);
    };
    await lasso(37, 50);
    await until(() => container.textContent!.includes('1 selected · 200 B'));
    await lasso(80, 90, true);
    await until(() => container.textContent!.includes('2 selected · 500 B'));
    await lasso(0, 200);
    await until(() => container.textContent!.includes('3 selected · 600 B'));
  });
});

test('arrow keys move the selection and shift extends it from the anchor', async () => {
  await withExplorer(async ({ profile, render, until, container }) => {
    vaultService.call = (async (op: string) => {
      if (op === 's3.list') return classedPage();
      throw new Error(`Unexpected operation: ${op}`);
    }) as typeof vaultService.call;
    await render(profile);
    await until(() => container.textContent!.includes('3 loaded items'));
    const press = (key: string, shiftKey = false) => act(async () => {
      window.dispatchEvent(new window.KeyboardEvent('keydown', { key, shiftKey, bubbles: true }) as unknown as Event);
    });
    await press('ArrowDown');
    expect(container.textContent).toContain('1 selected · 100 B');
    await press('ArrowDown');
    expect(container.textContent).toContain('1 selected · 200 B');
    await press('ArrowDown', true);
    expect(container.textContent).toContain('2 selected · 500 B');
    await press('ArrowUp', true);
    expect(container.textContent).toContain('1 selected · 200 B');
    await press('ArrowUp');
    expect(container.textContent).toContain('1 selected · 100 B');
  });
});

test('a bulk download queues every file under a selected folder with its relative name', async () => {
  await withExplorer(async ({ profile, render, until, container, button }) => {
    const trees: string[] = [];
    vaultService.call = (async (op: string, args: { prefix?: string }) => {
      if (op === 's3.list') {
        return { objects: [{ key: 'a.txt', size: 100, lastModified: '2025-01-01', eTag: '', storageClass: null }],
          prefixes: ['docs/'], isTruncated: false } satisfies ListObjectsResult;
      }
      if (op === 's3.listTree') {
        trees.push(args.prefix!);
        return { objects: [
          { key: 'docs/x.txt', size: 5, storageClass: 'STANDARD' },
          { key: 'docs/deep/y.txt', size: 7, storageClass: 'GLACIER' },
          { key: 'docs/empty/', size: 0, storageClass: null },
        ] };
      }
      throw new Error(`Unexpected operation: ${op}`);
    }) as typeof vaultService.call;
    const batches: { key: string; localPath?: string | null }[][] = [];
    const spy = spyOn(transferManager, 'enqueueDownloads').mockImplementation(async (_profile, items) => {
      batches.push(items.map(item => ({ key: item.key, localPath: item.localPath })));
      return { queued: items.map(() => crypto.randomUUID()), failed: [] };
    });
    try {
      await render(profile);
      await until(() => container.textContent!.includes('2 loaded items'));
      await selectAll(container);
      await act(async () => button('Download')!.click());
      await until(() => container.textContent!.includes('Queued 3 downloads'));
      expect(trees).toEqual(['docs/']);
      expect(batches).toHaveLength(1);
      expect([...batches[0]!].sort((a, b) => a.key.localeCompare(b.key))).toEqual([
        { key: 'a.txt', localPath: 'a.txt' },
        { key: 'docs/deep/y.txt', localPath: 'docs/deep/y.txt' },
        { key: 'docs/x.txt', localPath: 'docs/x.txt' },
      ]);
      expect(container.textContent).toContain('1 archived object included');
    } finally { spy.mockRestore(); }
  });
});

async function startDelete({ render, profile, until, container, button }: Fixture,
  respond: () => Promise<{ deleted: string[]; errors: { key: string; code: string; message: string }[] }>) {
  let deleting = false;
  vaultService.call = (async (op: string) => {
    if (op === 's3.list') return classedPage();
    if (op === 's3.delete') { deleting = true; return respond(); }
    throw new Error(`Unexpected operation: ${op}`);
  }) as typeof vaultService.call;
  await render(profile);
  await until(() => container.textContent!.includes('3 loaded items'));
  await selectAll(container);
  await act(async () => button('Delete…')!.click());
  await until(() => button('Delete 3 objects')?.disabled === false);
  await act(async () => button('Delete 3 objects')!.click());
  await until(() => deleting);
}

test('a delete reports each key that failed and clears the selection', async () => {
  await withExplorer(async fixture => {
    const { until, container } = fixture;
    await startDelete(fixture, async () => ({ deleted: ['a.txt', 'c.txt'],
      errors: [{ key: 'b.txt', code: 'AccessDenied', message: 'Access Denied' }] }));
    await until(() => container.textContent!.includes('Some keys failed to delete: b.txt (Access Denied)'));
    // A live view shows the failure in its own error banner, not the outer one.
    expect(container.textContent).toContain('Requests go through your Galiot server');
    await until(() => container.textContent!.includes('1 loaded item'));
    expect(container.textContent).not.toContain('selected');
    expect(container.querySelector('[role="alertdialog"]')).toBeNull();
  });
});

test('a delete that finishes after navigating away is reported in the outer banner', async () => {
  await withExplorer(async fixture => {
    const { render, profile, until, container } = fixture;
    const gate = Promise.withResolvers<void>();
    await startDelete(fixture, async () => {
      await gate.promise;
      return { deleted: ['a.txt', 'b.txt', 'c.txt'], errors: [] };
    });
    try {
      await render(profile, 'sub/');
      await until(() => container.textContent!.includes('3 loaded items'));
      expect(container.textContent).not.toContain('Deleted');
      gate.resolve();
      await until(() => container.textContent!.includes('Deleted 3 object(s).'));
    } finally { gate.resolve(); }
  });
});

test('Copy URI copies every selected key and reports an unavailable clipboard', async () => {
  await withExplorer(async ({ profile, render, until, container, button }) => {
    vaultService.call = (async (op: string) => {
      if (op === 's3.list') return classedPage();
      throw new Error(`Unexpected operation: ${op}`);
    }) as typeof vaultService.call;
    const copied: string[] = [];
    let blocked = false;
    Object.defineProperty(window.navigator, 'clipboard', { configurable: true, value: {
      writeText: async (text: string) => { if (blocked) throw new Error('denied'); copied.push(text); },
    } });
    await render(profile);
    await until(() => container.textContent!.includes('3 loaded items'));
    await selectAll(container);
    await act(async () => button('Copy URI')!.click());
    await until(() => container.textContent!.includes('Copied 3 S3 URIs.'));
    expect(copied).toEqual(['s3://archive/a.txt\ns3://archive/b.txt\ns3://archive/c.txt']);

    blocked = true;
    await act(async () => button('Copy URI')!.click());
    await until(() => container.textContent!.includes('Clipboard unavailable in this context.'));
  });
});

test('Exact size walks the selected folder and reports the scan', async () => {
  await withExplorer(async ({ profile, render, until, container, button }) => {
    const roots: string[] = [];
    vaultService.call = (async (op: string, args: { rootKey?: string }) => {
      if (op === 's3.list') return { objects: [], prefixes: ['docs/'], isTruncated: false } satisfies ListObjectsResult;
      if (op === 's3.folderStats') {
        roots.push(args.rootKey!);
        return { directories: ['docs/sub/'], truncated: false, entryCount: 2,
          files: [{ key: 'docs/a.bin', size: 2048, lastModified: '2025-01-01T00:00:00.000Z', eTag: '"e"', storageClass: null }] };
      }
      throw new Error(`Unexpected operation: ${op}`);
    }) as typeof vaultService.call;
    await render(profile);
    await until(() => container.textContent!.includes('1 loaded item'));
    await selectAll(container);
    await until(() => !!button('Exact size'));
    await act(async () => button('Exact size')!.click());
    await until(() => container.textContent!.includes('Scanned 2 entries — exact subtree size computed.'));
    expect(roots).toEqual(['docs/']);
  });
});

// The right-click menu inside the real folder view.

/** A folder and three files, with a list tall enough for its rows to be drawn. */
async function withMenuList(run: (fixture: Fixture & {
  row: (name: string) => HTMLElement;
  scroller: () => HTMLElement;
  fire: (target: Element, type: string, init?: object) => Promise<Event>;
  rightClick: (target: Element, init?: object) => Promise<Event>;
  key: (key: string, init?: object) => Promise<void>;
  menu: () => HTMLElement | null;
  item: (label: string) => HTMLElement;
  calls: { op: string; args: Record<string, unknown> }[];
}) => Promise<void>, next?: string) {
  await withExplorer(async (fixture) => {
    const { container, profile, render, until } = fixture;
    for (const [name, value] of [['clientWidth', 900], ['clientHeight', 400]] as const) {
      Object.defineProperty(window.HTMLElement.prototype, name, { configurable: true, get: () => value });
    }
    const calls: { op: string; args: Record<string, unknown> }[] = [];
    vaultService.call = (async (op: string, args: Record<string, unknown>) => {
      if (op === 's3.list') return { ...classedPage(), prefixes: ['docs/'], isTruncated: !!next, nextContinuationToken: next };
      calls.push({ op, args });
      if (op === 's3.head') return {};
      if (op === 's3.delete') return { deleted: args.keys, errors: [] };
      throw new Error(`Unexpected operation: ${op}`);
    }) as typeof vaultService.call;
    const fire = async (target: Element, type: string, init: object = {}) => {
      const Kind = type.startsWith('key') ? window.KeyboardEvent : type.startsWith('pointer') ? window.PointerEvent : window.MouseEvent;
      const event = new Kind(type, { bubbles: true, cancelable: true, ...init }) as unknown as Event;
      await act(async () => { target.dispatchEvent(event); });
      return event;
    };
    const menu = () => container.querySelector<HTMLElement>('[role="menu"]');
    await render(profile);
    await until(() => container.querySelectorAll('[id^="object-option-"]').length === 4);
    await run({ ...fixture, calls, fire, menu,
      row: name => container.querySelector<HTMLElement>(`[id^="object-option-"][aria-label="${name}"]`)!,
      scroller: () => container.querySelector('[role="grid"]')!.parentElement!,
      rightClick: async (target, init) => {
        await fire(target, 'pointerdown', { button: 2, pointerType: 'mouse' });
        await fire(target, 'mousedown', { button: 2 });
        return fire(target, 'contextmenu', { button: 2, clientX: 50, clientY: 50, ...init });
      },
      key: async (key, init) => { await fire(document.activeElement ?? document.body, 'keydown', { key, ...init }); },
      item: label => [...menu()!.querySelectorAll<HTMLElement>('[role="menuitem"]')].find(item => item.textContent === label)!,
    });
  });
}

test('a right-click acts on the row under it, or on the whole selection when the row is part of it', async () => {
  await withMenuList(async ({ container, button, row, rightClick, menu, scroller, fire }) => {
    const label = () => menu()?.getAttribute('aria-label');
    for (const view of ['List view', 'Grid view']) {
      await act(async () => container.querySelector<HTMLElement>(`button[title="${view}"]`)!.click());
      await fire(row('a.txt'), 'click');
      await fire(row('b.txt'), 'click', { ctrlKey: true });
      expect((await rightClick(row('b.txt'))).defaultPrevented).toBe(true);
      expect(label()).toBe('Actions for 2 items');
      expect(container.textContent).toContain('2 selected');

      await rightClick(row('c.txt'));
      expect(label()).toBe('Actions for c.txt');
      expect(container.textContent).toContain('1 selected · 300 B');
      await rightClick(row('docs (folder)'));
      expect(label()).toBe('Actions for docs');

      await fire(row('a.txt'), 'mousedown');
      await fire(row('a.txt'), 'click');
      await rightClick(scroller());
      expect(label()).toBe('Actions for this folder');
      expect(container.textContent).toContain('1 selected · 100 B');
      await fire(document.body, 'mousedown');
      await act(async () => button('Clear selection')!.click());
    }
  });
});

test('the selection bar keeps its own buttons for a file, a folder and several items', async () => {
  await withMenuList(async ({ container, button, row, fire }) => {
    const bar = () => [...button('Clear selection')!.parentElement!.querySelectorAll('button')]
      .map(({ textContent }) => textContent).filter(Boolean).join(', ');
    await fire(row('a.txt'), 'click');
    expect(bar()).toBe('Download, Open, Share, Details, Copy to, Copy URI, Delete…');
    await fire(row('docs (folder)'), 'click');
    expect(bar()).toBe('Exact size, Download, Copy to, Copy URI, Delete…');
    await fire(row('b.txt'), 'click', { ctrlKey: true });
    expect(bar()).toBe('Download, Copy URI, Delete…');
    expect(container.querySelector('[role="menu"]')).toBeNull();
  });
});

test('the browser keeps its own menu with Shift, on links, in text fields and for a long press', async () => {
  await withMenuList(async ({ container, row, rightClick, menu, fire }) => {
    const search = container.querySelector('input[placeholder="Search objects…"]')!;
    const link = row('docs (folder)').querySelector('a')!;
    for (const event of [
      await rightClick(row('a.txt'), { shiftKey: true }), await rightClick(link), await rightClick(search),
      await rightClick(container.querySelector('nav a')!),
    ]) expect(event.defaultPrevented).toBe(false);
    await fire(row('a.txt'), 'pointerdown', { pointerType: 'touch' });
    expect((await fire(row('a.txt'), 'contextmenu')).defaultPrevented).toBe(false);
    expect(menu()).toBeNull();
    expect(container.textContent).not.toContain('selected');
  });
});

test('Shift + F10 opens the menu of the active row, and the list ignores its keys meanwhile', async () => {
  await withMenuList(async ({ container, key, menu, fire }) => {
    const list = container.querySelector<HTMLElement>('[role="grid"]')!;
    await key('ArrowDown');
    await key('ArrowDown');
    expect(document.activeElement === list).toBe(true);
    expect(container.textContent).toContain('1 selected · 100 B');
    // The browser names the focused list, not the row, and Shift is still down.
    await key('F10', { shiftKey: true });
    await fire(list, 'contextmenu', { shiftKey: true, clientX: 450, clientY: 200 });
    expect(menu()!.getAttribute('aria-label')).toBe('Actions for a.txt');
    expect(document.activeElement!.textContent).toBe('Open');
    await key('ArrowDown');
    expect(document.activeElement!.textContent).toBe('Share');
    expect(container.textContent).toContain('1 selected · 100 B');
    await key('Escape');
    expect(menu()).toBeNull();
    expect(document.activeElement === list).toBe(true);
    await key('ArrowDown');
    expect(container.textContent).toContain('1 selected · 200 B');
  });
});

test('opening the menu cancels a lasso, and a late Ctrl + click does not change the selection', async () => {
  await withMenuList(async ({ container, scroller, fire, menu, row }) => {
    await fire(scroller(), 'mousedown', { button: 0, ctrlKey: true, clientX: 10, clientY: 5 });
    await fire(scroller(), 'contextmenu', { button: 0, ctrlKey: true, clientX: 10, clientY: 5 });
    expect(menu()!.getAttribute('aria-label')).toBe('Actions for this folder');
    await fire(scroller(), 'mousemove', { clientX: 200, clientY: 100 });
    await fire(scroller(), 'mouseup', { clientX: 200, clientY: 100 });
    expect(container.textContent).not.toContain('selected');

    await fire(row('a.txt'), 'mousedown', { button: 0, ctrlKey: true });
    await fire(row('a.txt'), 'contextmenu', { button: 0, ctrlKey: true });
    await fire(row('a.txt'), 'click', { ctrlKey: true });
    await act(async () => row('a.txt').querySelector<HTMLElement>('input')!.click());
    expect(menu()!.getAttribute('aria-label')).toBe('Actions for a.txt');
    expect(container.textContent).toContain('1 selected · 100 B');
  });
});

test('a refresh, a filter or a connection change closes the menu', async () => {
  await withMenuList(async ({ db, profile, container, button, row, scroller, rightClick, menu, until }) => {
    const settled = () => until(() => container.querySelectorAll('[id^="object-option-"]').length === 4 && !button('Refresh listing')!.disabled);
    const change = async (apply: () => Promise<unknown>) => {
      for (const target of ['row', 'space']) {
        await settled();
        await rightClick(target === 'row' ? row('a.txt') : scroller());
        expect(menu()).not.toBeNull();
        await apply();
        await until(() => menu() === null);
      }
    };
    await change(() => act(async () => button('Refresh listing')!.click()));
    await change(() => act(async () => { await db.query('UPDATE profiles SET encrypted_credentials = $2 WHERE id = $1',
      [profile.id, JSON.stringify({ iv: crypto.randomUUID(), ciphertext: 'peer' })]); }));
    await settled();
    await rightClick(row('a.txt'));
    await act(async () => button('Filters')!.click());
    await act(async () => container.querySelector<HTMLButtonElement>('#filter-storage-class')!.click());
    const glacier = [...container.querySelectorAll<HTMLElement>('[role="option"]')].find(option => option.textContent === 'GLACIER')!;
    await act(async () => glacier.click());
    await until(() => menu() === null);
  });
});

test('Delete… opens the review for exactly the rows of the menu, and deletes nothing by itself', async () => {
  await withMenuList(async ({ container, button, row, rightClick, item, menu, calls, until, fire }) => {
    await fire(row('b.txt'), 'click');
    await rightClick(row('c.txt'));
    await act(async () => item('Delete…').click());
    expect(menu()).toBeNull();
    await until(() => button('Delete 1 object')?.disabled === false);
    expect(calls.filter(({ op }) => op === 's3.delete')).toEqual([]);
    await act(async () => button('Delete 1 object')!.click());
    await until(() => container.textContent!.includes('Deleted 1 object(s).'));
    expect(calls.filter(({ op }) => op === 's3.delete').map(({ args }) => args.keys)).toEqual([['c.txt']]);
  });
});

test('Copy to and New folder keep the focus in their text box', async () => {
  await withMenuList(async ({ button, row, scroller, rightClick, item }) => {
    for (const [target, label] of [[() => row('a.txt'), 'Copy to'], [scroller, 'New folder']] as const) {
      await rightClick(target());
      await act(async () => item(label).click());
      expect(document.activeElement!.tagName).toBe('INPUT');
      await act(async () => button('Close dialog')!.click());
    }
  });
});

test('loading the next page waits while the menu is open', async () => {
  await withMenuList(async ({ row, rightClick, menu, key, until }) => {
    const nativeSet = window.setTimeout.bind(window);
    let waits = 0;
    Object.defineProperty(window, 'setTimeout', { configurable: true, value: (run: TimerHandler, delay?: number) => {
      if (delay === undefined || delay > 5000 || delay <= 4000) return nativeSet(run, delay);
      waits++;
      return nativeSet(() => {}, 0);
    } });
    try {
      await rightClick(row('a.txt'));
      expect(menu()).not.toBeNull();
      await act(async () => { await Bun.sleep(30); });
      expect(waits).toBe(0);
      await key('Escape');
      await until(() => waits === 1);
    } finally {
      Object.defineProperty(window, 'setTimeout', { configurable: true, value: nativeSet });
    }
  }, 'next');
});
