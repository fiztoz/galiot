import { afterEach, describe, expect, spyOn, test } from 'bun:test';
import { PGlite } from '@electric-sql/pglite';
import { pg_trgm } from '@electric-sql/pglite/contrib/pg_trgm';
import { Window } from 'happy-dom';
import { act } from 'react';
import type { Root } from 'react-dom/client';
import { PROFILE_SELECT_COLUMNS, type AppDB, type ConnectionRow } from '../db/client';
import { runMigrations } from '../db/migrations';
import { buildGaleonPreview, prepareGaleonImport } from '../vault/galeonImport';
import * as repository from '../vault/repository';
import type { ConnectionShare } from '../vault/share';
import { ConnectionDialog } from './ConnectionDialog';

const db = {} as AppDB;

const share = (headers: Record<string, string>): ConnectionShare => ({
  kind: 'galiot.connection',
  version: 1,
  name: 'Archive',
  endpoint: 'https://s3.example.com',
  region: 'us-east-1',
  bucket: 'archive',
  pathStyle: true,
  headers,
}) as ConnectionShare;

const row = (headers: Record<string, string>): ConnectionRow => ({
  id: '11111111-1111-4111-8111-111111111111',
  name: 'Archive',
  protocol: 's3',
  endpoint: 'https://s3.example.com',
  region: 'us-east-1',
  bucket: 'archive',
  path_style: true,
  network: 'server',
  storage_class: null,
  custom_headers: headers,
  created_at: '2026-01-01T00:00:00.000Z',
  updated_at: '2026-01-01T00:00:00.000Z',
});

let previous: PropertyDescriptorMap | null = null;
let root: Root | null = null;

afterEach(async () => {
  if (root) await act(async () => root!.unmount());
  root = null;
  if (previous) {
    for (const key of ['window', 'document', 'IS_REACT_ACT_ENVIRONMENT', 'navigator']) {
      if (previous[key]) Object.defineProperty(globalThis, key, previous[key]);
      else delete (globalThis as Record<string, unknown>)[key];
    }
  }
  previous = null;
});

async function mount(props: { editing?: ConnectionRow; draft?: ConnectionShare }): Promise<HTMLElement> {
  const window = new Window({ url: 'https://example.com' });
  previous = Object.getOwnPropertyDescriptors(globalThis);
  const globals = { window, document: window.document, IS_REACT_ACT_ENVIRONMENT: true, navigator: window.navigator };
  for (const [key, value] of Object.entries(globals)) {
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
  }
  const { createRoot } = await import('react-dom/client');
  const container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => root!.render(
    <ConnectionDialog db={db} open onClose={() => {}} editing={props.editing} draft={props.draft} />,
  ));
  return container;
}

async function type(container: HTMLElement, id: string, value: string): Promise<void> {
  const input = container.querySelector<HTMLInputElement>(`#${id}`)!;
  const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), 'value')!.set!;
  await act(async () => {
    setter.call(input, value);
    input.dispatchEvent(new (input.ownerDocument.defaultView as unknown as typeof globalThis).Event('input', { bubbles: true }));
  });
}

async function save(container: HTMLElement): Promise<void> {
  await type(container, 'conn-access-key', 'AKIAEXAMPLE');
  await type(container, 'conn-secret-key', 'example-secret');
  const form = container.querySelector('form')!;
  await act(async () => {
    form.dispatchEvent(new (form.ownerDocument.defaultView as unknown as typeof globalThis).Event('submit', { bubbles: true, cancelable: true }));
    await Bun.sleep(0);
  });
}

describe('custom headers in the connection dialog', () => {
  test('an imported storage-affecting header is warned about and dropped unless kept', async () => {
    const create = spyOn(repository, 'createConnection').mockResolvedValue(undefined as never);
    try {
      const container = await mount({
        draft: share({ 'x-tenant-id': 'acme', 'x-amz-storage-class': 'STANDARD_IA' }),
      });
      expect(container.textContent).toContain('change how objects are stored');
      expect(container.textContent).toContain('x-amz-storage-class: STANDARD_IA');
      const keep = container.querySelector<HTMLInputElement>('#conn-keep-storage-headers')!;
      expect(keep.checked).toBe(false);

      await save(container);
      expect(create).toHaveBeenCalledTimes(1);
      const saved = create.mock.calls[0]![1] as { customHeaders: Record<string, string> };
      expect(saved.customHeaders).toEqual({ 'x-tenant-id': 'acme' });
    } finally {
      create.mockRestore();
    }
  });

  test('keeping the imported header sends it to the save handler', async () => {
    const create = spyOn(repository, 'createConnection').mockResolvedValue(undefined as never);
    try {
      const container = await mount({ draft: share({ 'x-amz-storage-class': 'STANDARD_IA' }) });
      const keep = container.querySelector<HTMLInputElement>('#conn-keep-storage-headers')!;
      await act(async () => { keep.click(); });
      await save(container);
      const saved = create.mock.calls[0]![1] as { customHeaders: Record<string, string> };
      expect(saved.customHeaders).toEqual({ 'x-amz-storage-class': 'STANDARD_IA' });
    } finally {
      create.mockRestore();
    }
  });

  test('editing a row with a stored refused header says it is no longer sent', async () => {
    const container = await mount({ editing: row({ 'x-tenant-id': 'acme', 'x-amz-acl': 'public-read' }) });
    expect(container.textContent).toContain('These saved headers are no longer sent');
    expect(container.textContent).toContain('x-amz-acl');
    expect(container.textContent).not.toContain('x-tenant-id (');
  });
});

describe('path-style after a Galeon import', () => {
  // Galeon writes null when its "Virtual host style" switch is off, and true when it is on.
  for (const [useVirtualHostStyle, pathStyle] of [[null, true], [true, false]] as const) {
    test(`virtual host style ${useVirtualHostStyle ? 'on' : 'off'} in Galeon opens with path-style ${pathStyle ? 'ticked' : 'unticked'}`, async () => {
      const store = await PGlite.create(undefined, { extensions: { pg_trgm } });
      try {
        await runMigrations(store);
        const text = JSON.stringify({
          format: 'galeon.profiles', version: 1, includesSecrets: true,
          profiles: [{
            id: 'p1', name: 'Gateway', protocol: 's3', endpoint: 'https://s3.example.com', region: 'us-east-1',
            bucket: 'archive', accessKey: 'AKIAEXAMPLE', secretKey: 'example-secret', useVirtualHostStyle,
          }],
        });
        const { contentHash } = await buildGaleonPreview(text);
        const prepared = await prepareGaleonImport(text, contentHash, async () => ({ iv: 'iv', ciphertext: 'sealed' }));
        await repository.insertSealedConnections(store as unknown as AppDB, prepared.rows);
        const saved = await store.query<ConnectionRow>(`SELECT ${PROFILE_SELECT_COLUMNS} FROM profiles`);

        const container = await mount({ editing: saved.rows[0]! });
        const checkbox = container.querySelector<HTMLInputElement>('#conn-path-style')!;
        expect(checkbox.checked).toBe(pathStyle);
        // The setting that differs from the default is the one shown without a click.
        expect(checkbox.closest('details')!.open).toBe(!pathStyle);
      } finally {
        await store.close();
      }
    }, 30_000); // starting PGlite is slow on a busy machine
  }
});
