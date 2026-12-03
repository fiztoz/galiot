import { expect, test } from 'bun:test';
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
  render: (profile: ConnectionRow) => Promise<void>;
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
    for (let i = 0; i < 100 && !ready(); i++) await act(async () => { await Bun.sleep(10); });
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
      render: async current => act(async () => root.render(<PGliteProvider db={app}>
        <Explorer db={app} profile={current} onBack={() => {}} />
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
    vaultService.call = (async (op: string) => {
      if (op === 's3.list') { lists++; return page(); }
      if (op === 's3.head') { heads++; return lockCheck.promise; }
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
    await act(async () => { lockCheck.resolve({}); await Bun.sleep(20); });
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

test('a failed append that races with a peer completing the listing leaves no retry banner', async () => {
  await withExplorer(async ({ app, profile, render, until, container, button }) => {
    const pending = Promise.withResolvers<ListObjectsResult>();
    let appends = 0;
    vaultService.call = (async (op: string, args: { continuationToken?: string }) => {
      expect(op).toBe('s3.list');
      if (!args.continuationToken) return page('next');
      return ++appends === 1 ? pending.promise : page();
    }) as typeof vaultService.call;
    await render(profile);
    await until(() => button('Load more objects')?.disabled === false);
    await act(async () => button('Load more objects')!.click());
    await until(() => appends === 1);
    await act(async () => { await loadNextListingPage(app, profile, ''); });
    await until(() => !button('Load more objects'));
    await act(async () => { pending.reject(new Error('Provider rejected cursor')); await Bun.sleep(20); });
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
