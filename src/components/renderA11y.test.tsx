/**
 * Rendered-DOM accessibility checks for vault-gated dialogs.
 *
 * The interactive browser cannot create a vault (it refuses to type a master
 * password), so pixel-level checks stop at the gate. These tests close the gap
 * for the dialogs by actually mounting them in a DOM (happy-dom) and asserting
 * the accessibility contract: dialog role, modality, labelled heading, associated
 * input labels, and named actions. No credentials, no network, no browser.
 */
import { afterAll, describe, expect, spyOn, test } from 'bun:test';
import { PGliteProvider } from '@electric-sql/pglite-react';
import { Window } from 'happy-dom';
import { act, type ReactElement } from 'react';
import type { Root } from 'react-dom/client';
import type { ConnectionRow } from '../db/client';
import { ObjectActionDialog } from './ObjectActionDialog';
import { DeleteDialog, FOLDER_DELETE_PHRASE } from './DeleteDialog';
import type { DeletionPlan } from '../db/objects';
import { ShareConnectionDialog } from './ShareConnectionDialog';
import { CommandPalette } from './CommandPalette';
import { BucketSearchDialog } from './BucketSearchDialog';
import { ConnectionDialog } from './ConnectionDialog';
import { ConnectionsView } from './ConnectionsView';
import { GaleonImportDialog } from './GaleonImportDialog';
import { TransferDrawer } from './TransferDrawer';
import { LocalPane } from './LocalPane';
import { ExplorerFilterBar, EMPTY_FILTER_PANEL } from './ExplorerFilterBar';
import { CustomHeadersField } from './CustomHeadersField';
import { BuildMismatchScreen } from './BuildMismatchScreen';
import { DatabaseUpgradeFailedScreen, DatabaseUpgradeScreen } from './DatabaseUpgradeScreen';
import type { AppDB } from '../db/client';
import type { TransferTaskRow } from '../transfer/manager';
import * as repository from '../vault/repository';
import { vaultService } from '../vault/vaultService';
import { buildGaleonPreview, prepareGaleonImport } from '../vault/galeonImport';

const window = new Window();
// Minimal DOM globals for react-dom/client and the focus trap.
// Must run before loading react-dom/client so it detects DOM/input-event support.
const domGlobals = {
  window,
  document: window.document,
  navigator: window.navigator,
  HTMLElement: window.HTMLElement,
  Element: window.Element,
  Node: window.Node,
  SVGElement: window.SVGElement,
  getComputedStyle: window.getComputedStyle.bind(window),
  requestAnimationFrame: (cb: FrameRequestCallback) => setTimeout(() => cb(0), 0),
  cancelAnimationFrame: (id: number) => clearTimeout(id),
  IS_REACT_ACT_ENVIRONMENT: true,
};
// Saved so afterAll restores what was there before. Bun has its own navigator;
// deleting it breaks every test file that runs after this one.
const previousGlobals = Object.keys(domGlobals).map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const);
Object.assign(globalThis, domGlobals);

const { createRoot } = await import('react-dom/client');

const roots: Root[] = [];
function render(element: ReactElement): HTMLElement {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  roots.push(root);
  act(() => root.render(element));
  return container;
}

afterAll(() => {
  for (const root of roots) act(() => root.unmount());
  for (const [key, descriptor] of previousGlobals) {
    if (descriptor) Object.defineProperty(globalThis, key, descriptor);
    else Reflect.deleteProperty(globalThis, key);
  }
});

const profile = {
  id: 'p1',
  name: 'Archive',
  endpoint: 'https://s3.example.com',
  region: 'us-east-1',
  bucket: 'archive',
  path_style: true,
  custom_headers: null,
} as unknown as ConnectionRow;

/** Lets file reads and hashing finish. Waits for the outcome, not a fixed time, so a busy machine is fine. */
async function waitFor(done: () => boolean) {
  for (let i = 0; i < 1000 && !done(); i++) {
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 5)); });
  }
  expect(done()).toBe(true);
}

/** Selects files the way the picker does: sets the list, then fires change. */
async function chooseFiles(input: HTMLInputElement, files: File[], done: () => boolean) {
  Object.defineProperty(input, 'files', { value: files, configurable: true });
  act(() => { input.dispatchEvent(new window.Event('change', { bubbles: true }) as unknown as Event); });
  await waitFor(done);
}

const jsonFile = (name: string, content: unknown) => new File([JSON.stringify(content)], name, { type: 'application/json' });

describe('delete confirmation', () => {
  const setInputValue = (input: HTMLInputElement, value: string) => {
    const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), 'value')?.set;
    setter?.call(input, value);
    input.dispatchEvent(new window.Event('input', { bubbles: true }) as unknown as Event);
  };
  const deleteButton = (container: HTMLElement) =>
    [...container.querySelectorAll('button[type="submit"]')][0] as HTMLButtonElement;

  test('a folder delete stays disabled until the phrase is typed, then confirms the plan', async () => {
    const plan: DeletionPlan = { keys: ['photos/', 'photos/a.jpg', 'photos/b.jpg'], folders: ['photos/'], files: 2, bytes: 2048 };
    const confirmed: DeletionPlan[] = [];
    const container = render(
      <DeleteDialog plan={async () => plan} onConfirm={async (p) => { confirmed.push(p); }} onClose={() => {}} />,
    );
    await act(async () => {});
    const dialog = container.querySelector('[role="alertdialog"]');
    expect(dialog?.getAttribute('aria-modal')).toBe('true');
    expect(container.textContent).toContain('2 objects');
    expect(container.textContent).toContain('photos/a.jpg');
    expect(deleteButton(container).disabled).toBe(true);
    // Focus starts on Cancel, so Enter does not delete.
    expect((document.activeElement as HTMLElement | null)?.textContent?.trim()).toBe('Cancel');

    const phrase = container.querySelector('#delete-dialog-phrase') as HTMLInputElement;
    await act(async () => setInputValue(phrase, 'permanently'));
    expect(deleteButton(container).disabled).toBe(true);
    await act(async () => setInputValue(phrase, FOLDER_DELETE_PHRASE));
    expect(deleteButton(container).disabled).toBe(false);
    await act(async () => {
      container.querySelector('form')?.dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true }) as unknown as Event);
    });
    expect(confirmed).toEqual([plan]);
  });

  test('a file-only delete needs no phrase but still an explicit click', async () => {
    const plan: DeletionPlan = { keys: ['a.txt'], folders: [], files: 1, bytes: 10 };
    const container = render(<DeleteDialog plan={async () => plan} onConfirm={async () => {}} onClose={() => {}} />);
    await act(async () => {});
    expect(container.querySelector('#delete-dialog-phrase')).toBeNull();
    expect(deleteButton(container).disabled).toBe(false);
    expect(deleteButton(container).textContent).toContain('Delete 1 object');
  });
});

describe('rendered dialog accessibility', () => {
  test('ObjectActionDialog is a labelled modal with an associated input', () => {
    const el = render(
      <ObjectActionDialog
        title="Rename or move"
        label="Destination key"
        initialValue="a.txt"
        confirmLabel="Rename"
        onSubmit={async () => {}}
        onClose={() => {}}
      />,
    );
    const dialog = el.querySelector('[role="dialog"]');
    expect(dialog).not.toBeNull();
    expect(dialog?.getAttribute('aria-modal')).toBe('true');
    const labelledby = dialog?.getAttribute('aria-labelledby');
    expect(labelledby).toBe('object-action-title');
    expect(el.querySelector(`#${labelledby}`)?.textContent).toBe('Rename or move');
    const input = el.querySelector<HTMLInputElement>('#object-action-key');
    expect(input).not.toBeNull();
    expect(el.querySelector('label[for="object-action-key"]')?.textContent).toBe('Destination key');
    expect([...el.querySelectorAll('button')].some((b) => b.textContent?.includes('Rename'))).toBe(true);
  });

  test('ShareConnectionDialog is a labelled modal with named copy/save actions', () => {
    const el = render(<ShareConnectionDialog profile={profile} onClose={() => {}} />);
    const dialog = el.querySelector('[role="dialog"]');
    expect(dialog?.getAttribute('aria-modal')).toBe('true');
    expect(el.querySelector('#share-connection-title')?.textContent).toContain('Share connection');
    expect(el.querySelector('textarea')?.getAttribute('aria-label')).toBe('Connection JSON');
    const names = [...el.querySelectorAll('button')].map((b) => b.textContent ?? '');
    expect(names.some((n) => n.includes('Copy JSON'))).toBe(true);
    expect(names.some((n) => n.includes('Save file'))).toBe(true);
    // The payload must not carry key material.
    expect((el.querySelector('textarea') as HTMLTextAreaElement).value).not.toContain('secret');
  });

  test('CommandPalette is a labelled modal with a searchable command list', () => {
    const el = render(
      <CommandPalette
        commands={[
          { id: 'upload', label: 'Upload files', run: () => {} },
          { id: 'refresh', label: 'Refresh listing', run: () => {} },
        ]}
        onClose={() => {}}
      />,
    );
    const dialog = el.querySelector('[role="dialog"]');
    expect(dialog?.getAttribute('aria-modal')).toBe('true');
    expect(dialog?.getAttribute('aria-label')).toBe('Command palette');
    expect(el.querySelector('input')?.getAttribute('aria-label')).toBe('Command palette');
    const labels = [...el.querySelectorAll('li button')].map((b) => b.textContent ?? '');
    expect(labels.some((n) => n.includes('Upload files'))).toBe(true);
    expect(labels.some((n) => n.includes('Refresh listing'))).toBe(true);
  });

  test('BucketSearchDialog is a labelled modal with a named query field', () => {
    const el = render(
      <BucketSearchDialog
        db={{} as AppDB}
        profile={profile}
        initialQuery=""
        onNavigate={() => {}}
        onClose={() => {}}
      />,
    );
    const dialog = el.querySelector('[role="dialog"]');
    expect(dialog?.getAttribute('aria-modal')).toBe('true');
    expect(el.querySelector('#bucket-search-title')?.textContent).toContain('Search whole bucket');
    expect(el.querySelector('input')?.getAttribute('aria-label')).toBe('Search query');
    expect([...el.querySelectorAll('button')].some((b) => b.textContent?.includes('Search'))).toBe(true);
  });

  test('LocalPane frames the local folder as a download destination, not storage', () => {
    const el = render(<LocalPane onDownloadToLocal={() => {}} onError={() => {}} />);
    expect(el.textContent).toContain('Download folder');
    expect(el.textContent).toContain('This is not remote storage');
    expect([...el.querySelectorAll('button')].some((b) => b.textContent?.includes('Choose folder'))).toBe(true);
  });

  test('ExplorerFilterBar toggles an accessible panel with labelled inputs', () => {
    const el = render(<ExplorerFilterBar value={EMPTY_FILTER_PANEL} onChange={() => {}} />);
    const trigger = [...el.querySelectorAll('button')].find((b) => b.textContent?.includes('Filters'));
    expect(trigger?.getAttribute('aria-expanded')).toBe('false');
    act(() => trigger?.click());
    expect(trigger?.getAttribute('aria-expanded')).toBe('true');
    expect(el.querySelector('#filter-min-size')).not.toBeNull();
    expect(el.querySelector('label[for="filter-min-size"]')?.textContent).toContain('Minimum size');
    const close = el.querySelector<HTMLButtonElement>('button[aria-label="Close filters"]');
    act(() => close?.click());
    expect(el.querySelector('#filter-min-size')).toBeNull();
  });

  test('CustomHeadersField offers an add action and warns against secrets', () => {
    const el = render(
      <CustomHeadersField rows={[]} onChange={() => {}} inputClass="" labelClass="" />,
    );
    expect([...el.querySelectorAll('button')].some((b) => b.textContent?.includes('Add header'))).toBe(true);
    expect(el.textContent).toContain('Not for secrets');
  });

  for (const profiles of [[], [profile]]) {
    test(`one import control offers both sources with ${profiles.length} saved connections`, async () => {
      const rows = { rows: profiles, fields: [], totalCount: profiles.length };
      const db = { live: { query: async (_sql: string, _params: unknown, notify: (value: typeof rows) => void) => {
        notify(rows);
        return { unsubscribe() {} };
      } } } as unknown as AppDB;
      const el = render(<PGliteProvider db={db}><ConnectionsView db={db} /></PGliteProvider>);
      await act(async () => {});
      const buttons = el.querySelectorAll<HTMLButtonElement>('button[aria-label="Import connection"]');
      expect(buttons.length).toBe(1);
      const trigger = buttons[0]!;
      const panel = document.getElementById(trigger.getAttribute('aria-controls')!)!;
      const [shared, galeon] = panel.querySelectorAll<HTMLButtonElement>('button');
      expect(panel.hidden).toBe(true);
      expect(shared!.textContent).toBe('Shared connection file');
      expect(galeon!.textContent).toBe('Galeon export');
      act(() => trigger.click());
      expect(trigger.getAttribute('aria-expanded')).toBe('true');
      act(() => { galeon!.focus(); galeon!.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }) as unknown as Event); });
      expect(panel.hidden).toBe(true);
      expect(document.activeElement).toBe(trigger);

      let picks = 0;
      el.querySelector<HTMLInputElement>('input[type="file"]')!.click = () => { picks++; };
      act(() => trigger.click());
      act(() => shared!.click());
      expect(picks).toBe(1);
      expect(panel.hidden).toBe(true);
      expect(el.querySelector('[role="dialog"]')).toBeNull();
      act(() => trigger.click());
      act(() => galeon!.click());
      expect(el.querySelector('[role="dialog"] #galeon-import-title')).not.toBeNull();
      expect(picks).toBe(1);
      act(() => el.querySelector<HTMLButtonElement>('button[aria-label="Close import dialog"]')!.click());
      expect(document.activeElement).toBe(trigger);
      act(() => trigger.click());
      act(() => document.body.dispatchEvent(new window.PointerEvent('pointerdown', { bubbles: true }) as unknown as Event));
      expect(panel.hidden).toBe(true);
    });
  }

  test('a connection card has one focusable open action and separate management actions', async () => {
    const rows = { rows: [profile], fields: [], totalCount: 1 };
    const db = { live: { query: async (_sql: string, _params: unknown, notify: (value: typeof rows) => void) => {
      notify(rows);
      return { unsubscribe: () => {} };
    } } } as unknown as AppDB;
    const el = render(<PGliteProvider db={db}><ConnectionsView db={db} /></PGliteProvider>);
    await act(async () => {});
    const open = el.querySelector<HTMLButtonElement>('button[aria-label="Open Archive"]')!;
    const actions = ['Share', 'Edit', 'Delete'].map(action =>
      el.querySelector<HTMLButtonElement>(`button[aria-label="${action} Archive"]`)!);
    expect(open).not.toBeNull();
    expect(open.tabIndex).toBe(0);
    expect(open.classList.contains('after:-inset-px')).toBe(true);
    for (const action of actions) {
      expect(open.contains(action)).toBe(false);
      expect(action.classList.contains('z-10')).toBe(true);
    }
    act(() => actions[2]!.click());
    expect(el.contains(open)).toBe(true);
    const cancel = el.querySelector<HTMLButtonElement>('button[aria-label="Cancel delete"]')!;
    expect(cancel.classList.contains('z-10')).toBe(true);
    act(() => cancel.click());
    expect(el.querySelector('button[aria-label="Delete Archive"]')).not.toBeNull();
  });

  test('ConnectionDialog is a labelled modal with associated fields and clears errors on edit or test', async () => {
    const el = render(
      <ConnectionDialog db={{} as AppDB} open={true} onClose={() => {}} />,
    );
    const dialog = el.querySelector('[role="dialog"]');
    expect(dialog).not.toBeNull();
    expect(dialog?.getAttribute('aria-modal')).toBe('true');
    const labelledby = dialog?.getAttribute('aria-labelledby');
    expect(labelledby).toBe('connection-title');
    expect(el.querySelector(`#${labelledby}`)?.textContent).toBe('Add connection');

    const bucketLabel = el.querySelector('label[for="conn-bucket"]');
    const bucketInput = el.querySelector<HTMLInputElement>('#conn-bucket');
    expect(bucketLabel?.id).toBe('conn-bucket-label');
    expect(bucketLabel?.textContent).toBe('Bucket');
    expect(bucketInput).not.toBeNull();
    expect(bucketInput?.getAttribute('aria-labelledby')).toBe('conn-bucket-label');

    const setInputValue = (input: HTMLInputElement, value: string) => {
      const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')?.set;
      setter?.call(input, value);
      input.dispatchEvent(new window.Event('input', { bubbles: true }) as unknown as Event);
    };

    act(() => {
      if (bucketInput) setInputValue(bucketInput, 'example-bucket');
    });
    expect(bucketInput?.value).toBe('example-bucket');
    expect(el.querySelector('label[for="conn-bucket"]')?.textContent).toBe('Bucket');
    if (bucketInput && 'labels' in bucketInput && bucketInput.labels) {
      expect(bucketInput.labels[0]?.textContent).toBe('Bucket');
    }

    const pathStyle = el.querySelector<HTMLInputElement>('#conn-path-style');
    // Themed checkbox: the native input stays for semantics but is visually
    // replaced, and its wrapping label still names it.
    expect(pathStyle?.type).toBe('checkbox');
    expect(pathStyle?.className).toContain('h-full w-full');
    expect(pathStyle?.labels?.[0]?.textContent).toContain('Path-style addressing');
    expect(pathStyle?.checked).toBe(true);
    // The default needs no attention, so the advanced section stays closed.
    expect(pathStyle?.closest('details')?.open).toBe(false);

    const verifyEditor = el.querySelector<HTMLInputElement>('#conn-verify-editor-writes');
    expect(verifyEditor?.type).toBe('checkbox');
    expect(verifyEditor?.checked).toBe(false);
    expect(verifyEditor?.labels?.[0]?.textContent).toContain('Verify editor saves automatically');
    expect(verifyEditor?.labels?.[0]?.textContent).toContain('test object');

    const sessionTokenLabel = el.querySelector('label[for="conn-session-token"]');
    const sessionTokenInput = el.querySelector<HTMLInputElement>('#conn-session-token');
    expect(sessionTokenLabel?.textContent).toContain('Session Token');
    expect(sessionTokenInput).not.toBeNull();
    expect(sessionTokenInput?.type).toBe('password');

    const form = el.querySelector('form');
    const submitForm = () => {
      form?.dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true }) as unknown as Event);
    };

    // Trigger validation error on Save.
    act(submitForm);
    expect(el.querySelector('[role="alert"]')?.textContent).toContain('Connection name is required.');

    // Typing into #conn-name clears the error banner.
    const nameInput = el.querySelector<HTMLInputElement>('#conn-name');
    expect(nameInput).not.toBeNull();
    act(() => {
      if (nameInput) setInputValue(nameInput, 'Archive');
    });
    expect(el.querySelector('[role="alert"]')?.textContent ?? null).toBeNull();

    // Re-trigger validation error, then click Test connection: stale alert clears and never stacks.
    act(() => {
      if (nameInput) setInputValue(nameInput, '');
    });
    act(submitForm);
    expect(el.querySelector('[role="alert"]')?.textContent).toContain('Connection name is required.');

    const testButton = [...el.querySelectorAll('button')].find((b) =>
      b.textContent?.includes('Test connection'),
    );
    expect(testButton).toBeDefined();
    await act(async () => {
      testButton?.click();
    });
    expect(el.querySelector('[role="alert"]')?.textContent ?? null).toBeNull();
    const matches = el.textContent?.match(/Connection name is required\./g) ?? [];
    expect(matches.length).toBe(1);
  });

  test('TransferDrawer exposes an accessible disclosure pill, empty state, and progressbar tasks', () => {
    const createMockDb = (tasks: TransferTaskRow[]): AppDB =>
      ({
        live: {
          query: async (
            sql: string,
            _params: unknown[] | undefined,
            cb: (res: { rows: unknown[]; fields: unknown[]; totalCount: number }) => void,
          ) => {
            const rows = sql.includes('transfer_tasks') ? tasks : [];
            cb({ rows, fields: [], totalCount: rows.length });
            return { unsubscribe: () => {} };
          },
        },
      }) as unknown as AppDB;

    const emptyDb = createMockDb([]);
    const emptyEl = render(
      <PGliteProvider db={emptyDb}>
        <TransferDrawer db={emptyDb} />
      </PGliteProvider>,
    );

    const pill = [...emptyEl.querySelectorAll('button')].find((b) =>
      b.textContent?.includes('Transfers'),
    );
    expect(pill).toBeDefined();
    expect(pill?.getAttribute('aria-expanded')).toBe('false');
    expect(pill?.getAttribute('aria-controls')).toBe('transfer-drawer-panel');
    expect(pill?.querySelector('.lucide-chevron-up')).not.toBeNull();
    expect(emptyEl.querySelector('#transfer-drawer-panel')?.id ?? null).toBeNull();

    act(() => pill?.click());
    expect(pill?.getAttribute('aria-expanded')).toBe('true');
    expect(pill?.querySelector('.lucide-chevron-down')).not.toBeNull();
    const panel = emptyEl.querySelector('#transfer-drawer-panel');
    expect(panel).not.toBeNull();
    expect(panel?.textContent).toContain('No transfers yet');
    expect(panel?.textContent).toContain('Uploads and downloads appear here with progress and resume controls.');

    const collapseBtn = emptyEl.querySelector<HTMLButtonElement>('button[aria-label="Collapse transfers"]');
    expect(collapseBtn).not.toBeNull();
    act(() => collapseBtn?.click());
    expect(emptyEl.querySelector('#transfer-drawer-panel')?.id ?? null).toBeNull();
    expect(pill?.getAttribute('aria-expanded')).toBe('false');

    const taskDb = createMockDb([
      {
        id: 't1',
        profile_id: 'p1',
        direction: 'upload',
        remote_key: 'docs/report.txt',
        local_path: 'report.txt',
        file_size: 100,
        bytes_transferred: 40,
        status: 'paused',
        speed_bytes_sec: 0,
        upload_id: 'u1',
        error_message: null,
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      },
    ]);
    const taskEl = render(
      <PGliteProvider db={taskDb}>
        <TransferDrawer db={taskDb} />
      </PGliteProvider>,
    );
    const taskPill = [...taskEl.querySelectorAll('button')].find((b) =>
      b.textContent?.includes('Transfers'),
    );
    act(() => taskPill?.click());
    const progress = taskEl.querySelector('[role="progressbar"]');
    expect(progress).not.toBeNull();
    expect(progress?.getAttribute('aria-valuenow')).toBe('40');
    expect(progress?.getAttribute('aria-label')).toContain('docs/report.txt');
  });

  test('GaleonImportDialog is a labelled modal only rendered when open', () => {
    const el = render(
      <GaleonImportDialog db={{} as AppDB} open={true} onClose={() => {}} onAddKeys={() => {}} />,
    );
    const dialog = el.querySelector('[role="dialog"]');
    expect(dialog).not.toBeNull();
    expect(dialog?.getAttribute('aria-modal')).toBe('true');
    const labelledby = dialog?.getAttribute('aria-labelledby');
    expect(labelledby).toBe('galeon-import-title');
    expect(el.querySelector(`#${labelledby}`)?.textContent).toBe('Import from Galeon');
    expect(el.querySelector('button[aria-label="Close import dialog"]')).not.toBeNull();
  });

  test('GaleonImportDialog imports several files and reports each one by name', async () => {
    const galeon = (name: string, ...profiles: Record<string, unknown>[]) => jsonFile(name, {
      format: 'galeon.profiles', version: 1, includesSecrets: true,
      profiles: profiles.map((extra) => ({
        protocol: 's3', endpoint: 'https://s3.example.com', region: 'us-east-1',
        bucket: 'b', accessKey: 'AKIAEXAMPLE', secretKey: 'super-secret', ...extra,
      })),
    });
    const call = spyOn(vaultService, 'call').mockImplementation((async (method: string, params: { file: File; expectedHash: string }) => {
      const text = await params.file.text();
      return method === 'galeon.preview'
        ? buildGaleonPreview(text)
        : { ...(await prepareGaleonImport(text, params.expectedHash, async () => ({ iv: 'iv', ciphertext: 'sealed' }))), generation: 'g1' };
    }) as never);
    const saved: unknown[] = [];
    const db = { transaction: async (run: (tx: unknown) => Promise<void>) => run({
      query: async (sql: string, params: unknown[]) => {
        if (sql.includes('FROM _meta')) {
          return { rows: [['salt', 's'], ['wrapped_dek', 'w'], ['vault_generation', 'g1']].map(([key, value]) => ({ key, value })) };
        }
        if (params[1] === 'Unsaveable') throw new Error('disk full');
        saved.push(params[1]);
        return { rows: [] };
      },
    }) } as unknown as AppDB;
    try {
      const counts: number[] = [];
      const handedOver: string[] = [];
      const el = render(<GaleonImportDialog db={db} open onClose={() => {}} onImported={(count) => counts.push(count)}
        onAddKeys={(connections) => handedOver.push(...connections.map(({ fileName, entry }) => `${fileName}: ${entry.name}`))} />);
      const input = el.querySelector<HTMLInputElement>('input[type="file"]')!;
      expect(input.multiple).toBe(true);

      // Nothing readable: stay on the chooser and say why.
      await chooseFiles(input, [new File(['nope'], 'broken.json')], () => el.querySelector('[role="alert"]') !== null);
      expect(el.querySelector('[role="alert"]')?.textContent).toContain('broken.json: That file is not valid JSON.');
      expect(el.textContent).toContain('Choose Galeon exports');

      await chooseFiles(input, [
        galeon('a.json', { name: 'One' }, { name: 'Two' }, { name: 'Tunnel', protocol: 'sftp' }),
        new File(['nope'], 'broken.json'),
        galeon('locked.json', { name: 'Unsaveable' }),
        galeon('b.json', { name: 'Three' }, { name: 'Keyless', accessKey: undefined, secretKey: undefined }),
      ], () => el.querySelectorAll('section').length === 3);
      expect(el.textContent).toContain('4 of 6 connections from 3 files ready to import');
      expect(el.querySelector('[role="alert"]')?.textContent).toContain('1 file cannot be imported');
      expect([...el.querySelectorAll('section')].map((section) => section.getAttribute('aria-label'))).toEqual(['a.json', 'locked.json', 'b.json']);
      expect(el.textContent).toContain('1 connection exported without keys');
      expect(el.innerHTML).not.toContain('super-secret');

      const importButton = [...el.querySelectorAll('button')].find((b) => b.textContent?.includes('Import 4 connections'))!;
      act(() => importButton.click());
      await waitFor(() => el.querySelector('[role="status"]') !== null);
      expect(saved).toEqual(['One', 'Two', 'Three']);
      expect(counts).toEqual([3]);
      expect(el.querySelector('[role="status"]')?.textContent).toContain('Imported 3 connections from 2 of 4 files');
      const lines = [...el.querySelector('ul[aria-label="Result for each file"]')!.children].map((li) => li.textContent);
      expect(lines).toHaveLength(4);
      expect(lines[0]).toContain('a.json: 2 imported, 1 skipped');
      expect(lines[0]).toContain('SFTP');
      expect(lines[1]).toBe('broken.json: not imported. That file is not valid JSON.');
      expect(lines[2]).toBe('locked.json: not imported. disk full');
      expect(lines[3]).toBe('b.json: 1 imported, 1 without keys');

      const button = (label: string) => [...el.querySelectorAll('button')].find((b) => b.textContent?.includes(label));
      act(() => button('Enter keys for 1 connection')!.click());
      expect(handedOver).toEqual(['b.json: Keyless']);

      // With nothing to import directly, the preview goes straight to the keys.
      handedOver.length = 0;
      await chooseFiles(input, [galeon('bare.json', { name: 'Bare', accessKey: undefined, secretKey: undefined })],
        () => el.querySelector('section[aria-label="bare.json"]') !== null);
      expect(button('Import 0')).toBeUndefined();
      act(() => button('Enter keys for 1 connection')!.click());
      expect(handedOver).toEqual(['bare.json: Bare']);
    } finally {
      call.mockRestore();
    }
  });

  test('several shared connection files open one form each and bad ones are named', async () => {
    const rows = { rows: [], fields: [], totalCount: 0 };
    const db = { live: { query: async (_sql: string, _params: unknown, notify: (value: typeof rows) => void) => {
      notify(rows);
      return { unsubscribe() {} };
    } } } as unknown as AppDB;
    const el = render(<PGliteProvider db={db}><ConnectionsView db={db} /></PGliteProvider>);
    await act(async () => {});
    const shared = (name: string) => jsonFile(`${name}.json`, {
      kind: 'galiot.connection', version: 1, name, endpoint: 'https://s3.example.com', region: 'us-east-1', bucket: `${name}-bucket`, pathStyle: true, headers: {},
    });
    const input = el.querySelector<HTMLInputElement>('input[type="file"]')!;
    expect(input.multiple).toBe(true);
    const dialogOpen = () => el.querySelector('[role="dialog"]') !== null;
    await chooseFiles(input, [shared('first'), new File(['nope'], 'broken.json'), shared('second')], dialogOpen);

    const name = () => el.querySelector<HTMLInputElement>('#conn-name')?.value;
    const close = () => act(() => el.querySelector<HTMLButtonElement>('button[aria-label="Close dialog"]')!.click());
    expect(name()).toBe('first');
    expect(el.textContent).toContain('File 1 of 2: first.json.');
    expect(el.querySelector('ul[aria-label="Files that were not imported"]')?.textContent).toContain('broken.json: This is not JSON');
    close();
    expect(name()).toBe('second');
    expect(el.textContent).toContain('File 2 of 2: second.json.');
    close();
    expect(el.querySelector('[role="dialog"]')).toBeNull();

    // One file alone behaves as before: a prefilled form and no file counter.
    await chooseFiles(input, [shared('only')], dialogOpen);
    expect(name()).toBe('only');
    expect(el.textContent).not.toContain('File 1 of 1');
    expect(el.querySelector('ul[aria-label="Files that were not imported"]')).toBeNull();
    close();
    expect(el.querySelector('[role="dialog"]')).toBeNull();
  });

  test('Galeon connections without keys open prefilled forms and keep their storage class', async () => {
    const rows = { rows: [], fields: [], totalCount: 0 };
    const db = { live: { query: async (_sql: string, _params: unknown, notify: (value: typeof rows) => void) => {
      notify(rows);
      return { unsubscribe() {} };
    } } } as unknown as AppDB;
    const call = spyOn(vaultService, 'call').mockImplementation((async (_method: string, params: { file: File }) =>
      buildGaleonPreview(await params.file.text())) as never);
    const create = spyOn(repository, 'createConnection').mockResolvedValue('id');
    try {
      const el = render(<PGliteProvider db={db}><ConnectionsView db={db} /></PGliteProvider>);
      await act(async () => {});
      act(() => el.querySelector<HTMLButtonElement>('button[aria-label="Import connection"]')!.click());
      act(() => [...el.querySelectorAll('button')].find((b) => b.textContent === 'Galeon export')!.click());
      const bare = (name: string) => ({ name, protocol: 's3', endpoint: 'https://s3.example.com', region: 'us-east-1', bucket: `${name}-bucket`, storageClass: 'GLACIER' });
      await chooseFiles(el.querySelector<HTMLInputElement>('input[aria-label="Select Galeon profile exports"]')!, [
        jsonFile('galeon.json', { format: 'galeon.profiles', version: 1, includesSecrets: false, profiles: [bare('first'), bare('second')] }),
      ], () => el.querySelector('section') !== null);
      act(() => [...el.querySelectorAll('button')].find((b) => b.textContent?.includes('Enter keys for 2 connections'))!.click());

      const field = (id: string) => el.querySelector<HTMLInputElement>(`#${id}`)!;
      const type = (input: HTMLInputElement, value: string) => act(() => {
        Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), 'value')?.set?.call(input, value);
        input.dispatchEvent(new window.Event('input', { bubbles: true }) as unknown as Event);
      });
      expect(field('conn-name').value).toBe('first');
      expect(el.textContent).toContain('Connection 1 of 2, from galeon.json.');
      type(field('conn-access-key'), 'AKIATYPED');
      type(field('conn-secret-key'), 'typed-secret');
      act(() => { el.querySelector('form')!.dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true }) as unknown as Event); });
      await waitFor(() => field('conn-name').value === 'second');
      expect(create.mock.calls.map(([, input]) => [input.name, input.bucket, input.pathStyle, input.accessKeyId, input.storageClass]))
        .toEqual([['first', 'first-bucket', true, 'AKIATYPED', 'GLACIER']]);

      // The next form is prefilled, and the keys typed for the first are gone.
      expect(field('conn-name').value).toBe('second');
      expect(field('conn-secret-key').value).toBe('');
    } finally {
      call.mockRestore();
      create.mockRestore();
    }
  });

  test('BuildMismatchScreen names the other-tab problem and offers a focusable Reload button', () => {
    const el = render(<BuildMismatchScreen />);
    const alert = el.querySelector('[role="alert"]');
    expect(alert).not.toBeNull();
    const labelledby = alert?.getAttribute('aria-labelledby');
    expect(labelledby).toBe('build-mismatch-title');
    expect(el.querySelector(`#${labelledby}`)?.textContent).toBeTruthy();
    expect(alert?.textContent).toContain('was updated in another tab');
    expect(alert?.textContent).toContain('Close or reload your other');
    expect(alert?.textContent).not.toContain('private browsing');
    const reload = [...el.querySelectorAll('button')].find((b) => b.textContent?.trim() === 'Reload');
    expect(reload).toBeDefined();
    expect(reload?.disabled).toBe(false);
    act(() => reload?.focus());
    expect(document.activeElement === reload).toBe(true);
  });

  test('BuildMismatchScreen Reload calls onReload when given, and reloads the page otherwise', () => {
    let reloads = 0;
    const location = window.location as { reload: () => void };
    const originalReload = location.reload;
    location.reload = () => { reloads++; };
    try {
      let handled = 0;
      const withHandler = render(<BuildMismatchScreen onReload={() => { handled++; }} />);
      const reloadButton = (el: HTMLElement) => [...el.querySelectorAll('button')].find((b) => b.textContent?.trim() === 'Reload');
      // The wording does not change with the handler.
      expect(withHandler.querySelector('[role="alert"]')?.textContent).toContain('Close or reload your other');
      act(() => reloadButton(withHandler)?.click());
      expect(handled).toBe(1);
      expect(reloads).toBe(0);

      const plain = render(<BuildMismatchScreen />);
      act(() => reloadButton(plain)?.click());
      expect(reloads).toBe(1);
      expect(handled).toBe(1);
    } finally {
      location.reload = originalReload;
    }
  });

  test('DatabaseUpgradeFailedScreen Retry calls its handler without reloading, and shows a retry in progress', () => {
    let reloads = 0;
    const location = window.location as { reload: () => void };
    const originalReload = location.reload;
    location.reload = () => { reloads++; };
    try {
      let retried = 0;
      const render1 = (retrying: boolean) => render(
        <DatabaseUpgradeFailedScreen
          reason="The old local database could not be opened."
          onRetry={() => { retried++; }}
          retrying={retrying}
          onStartFresh={() => {}}
        />,
      );
      const idle = render1(false);
      const retry = [...idle.querySelectorAll('button')].find((b) => b.textContent?.trim() === 'Retry');
      act(() => retry?.click());
      expect(retried).toBe(1);
      expect(reloads).toBe(0);

      const busy = render1(true);
      const waiting = [...busy.querySelectorAll('button')].find((b) => b.textContent?.trim() === 'Retrying…');
      expect(waiting?.disabled).toBe(true);
      act(() => waiting?.click());
      expect(retried).toBe(1);
    } finally {
      location.reload = originalReload;
    }
  });

  test('DatabaseUpgradeScreen is a labelled, busy dialog that says the upgrade happens once', () => {
    const el = render(<DatabaseUpgradeScreen />);
    const dialog = el.querySelector('[role="dialog"]');
    expect(dialog).not.toBeNull();
    expect(dialog?.getAttribute('aria-modal')).toBe('true');
    expect(dialog?.getAttribute('aria-busy')).toBe('true');
    const heading = el.querySelector(`#${dialog?.getAttribute('aria-labelledby')}`);
    expect(heading?.tagName).toBe('H2');
    expect(heading?.textContent).toBe('Upgrading local database…');
    const description = el.querySelector(`#${dialog?.getAttribute('aria-describedby')}`);
    expect(description?.textContent).toContain('This happens once');
    expect(description?.textContent).toContain('takes a few seconds');
    expect(dialog?.querySelector('[role="progressbar"]')?.getAttribute('aria-label')).toBeTruthy();
    expect(dialog?.querySelectorAll('button')).toHaveLength(0);
  });

  test('DatabaseUpgradeFailedScreen shows the reason, Retry and a confirmed Start fresh, and keeps the old data', () => {
    let retried = 0;
    let startedFresh = 0;
    const el = render(
      <DatabaseUpgradeFailedScreen
        reason="Copying into the new local database failed."
        detail="Error: disk full"
        onRetry={() => { retried++; }}
        onStartFresh={() => { startedFresh++; }}
      />,
    );
    const dialog = el.querySelector('[role="alertdialog"]');
    expect(dialog).not.toBeNull();
    expect(dialog?.getAttribute('aria-modal')).toBe('true');
    const heading = el.querySelector(`#${dialog?.getAttribute('aria-labelledby')}`);
    expect(heading?.tagName).toBe('H2');
    expect(heading?.textContent).toBe('The local database could not be upgraded');
    const description = el.querySelector(`#${dialog?.getAttribute('aria-describedby')}`);
    expect(description?.textContent).toContain('Copying into the new local database failed.');
    expect(description?.textContent).toContain('old data stays on this device and is not deleted');
    expect(dialog?.textContent).toContain('Error: disk full');
    expect(dialog?.textContent).not.toMatch(/backup|download/i);

    const button = (name: string) => [...el.querySelectorAll('button')].find((b) => b.textContent?.trim() === name);
    expect([...el.querySelectorAll('button')].map((b) => b.textContent?.trim())).toEqual(['Retry', 'Start fresh…']);
    act(() => button('Retry')?.click());
    expect(retried).toBe(1);

    // Start fresh asks once more before it records anything.
    act(() => button('Start fresh…')?.click());
    expect(startedFresh).toBe(0);
    const confirm = button('Start fresh');
    expect(confirm).toBeDefined();
    const why = el.querySelector(`#${confirm?.getAttribute('aria-describedby')}`);
    expect(why?.textContent).toContain('not deleted');
    act(() => button('Cancel')?.click());
    expect(button('Retry')).toBeDefined();

    act(() => button('Start fresh…')?.click());
    act(() => button('Start fresh')?.click());
    expect(startedFresh).toBe(1);
    expect(button('Starting fresh…')?.disabled).toBe(true);
    expect(button('Cancel')?.disabled).toBe(true);
  });
});
