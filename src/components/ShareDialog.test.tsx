import { expect, mock, spyOn, test } from 'bun:test';
import { PGlite } from '@electric-sql/pglite';
import { live } from '@electric-sql/pglite/live';
import { pg_trgm } from '@electric-sql/pglite/contrib/pg_trgm';
import { PGliteProvider } from '@electric-sql/pglite-react';
import { Window } from 'happy-dom';
import { act } from 'react';
import type { AppDB, ObjectRow } from '../db/client';
import { runMigrations } from '../db/migrations';
import { vaultService } from '../vault/vaultService';
import { ShareDialog } from './ShareDialog';

test('object sharing, stale selection and connection-wide revocation use distinct controls', async () => {
  const db = await PGlite.create({ extensions: { pg_trgm, live } });
  const window = new Window({ url: 'https://example.com' });
  class TestClipboardItem {
    constructor(readonly items: { 'text/plain': Promise<Blob> }) {}
  }
  const clipboard = {
    write: mock(async ([item]: TestClipboardItem[]) => { await item!.items['text/plain']; }),
    writeText: mock(async (_text: string) => {}),
  };
  Object.defineProperty(window.navigator, 'clipboard', { value: clipboard });
  const globals = {
    window, document: window.document, IS_REACT_ACT_ENVIRONMENT: true,
    ClipboardItem: TestClipboardItem, navigator: window.navigator,
  };
  const previous = Object.getOwnPropertyDescriptors(globalThis);
  for (const [key, value] of Object.entries(globals)) {
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
  }
  const rpc = spyOn(vaultService, 'call');
  const { createRoot } = await import('react-dom/client');
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  const id = crypto.randomUUID();
  const target = { profile_id: id, bucket: 'archive', target_identity: 'current' };
  const file = { profile_id: id, bucket: 'archive', key: 'item' } as ObjectRow;
  const render = async (object: ObjectRow | null, identity: string) => {
    await act(async () => root.render(
      <PGliteProvider db={db}><ShareDialog db={db as unknown as AppDB} target={target}
        currentIdentity={identity} file={object} onClose={() => {}} /></PGliteProvider>,
    ));
  };
  async function waitForRows(count: number) {
    for (let i = 0; i < 100 && container.querySelectorAll('li').length !== count; i++) {
      await act(async () => { await Bun.sleep(10); });
    }
    expect(container.querySelectorAll('li')).toHaveLength(count);
  }
  try {
    await runMigrations(db);
    await db.query(`INSERT INTO profiles (id, name, protocol, endpoint, region, bucket, encrypted_credentials)
      VALUES ($1, 'Test', 's3', 'https://s3.example.com', 'us-east-1', 'archive', '{}')`, [id]);
    const records = [
      { identity: 'current', key: 'item', type: 'server' },
      { identity: 'earlier', key: 'item', type: 'server' },
      { identity: null, key: 'item', type: 'legacy' },
      { identity: 'earlier', key: 'missing-key', type: 'server' },
    ];
    for (const [index, record] of records.entries()) {
      const encrypted = record.type === 'legacy' ? null
        : JSON.stringify({ ciphertext: `sealed-${index}`, iv: `iv-${index}` });
      await db.query(`INSERT INTO presigned_history
          (id, profile_id, bucket, key, target_identity, encrypted_url, link_type, permission, expires_at)
        VALUES ($1, $2, 'archive', $3, $4, $5, $6, 'read', NOW() + INTERVAL '1 hour')`,
      [crypto.randomUUID(), id, record.key, record.identity, encrypted, record.type]);
    }

    await render(file, 'current');
    await waitForRows(1);
    const copyButton = container.querySelector<HTMLButtonElement>('button[aria-label="Copy URL"]')!;
    expect(copyButton).not.toBeNull();
    expect(container.querySelector('button[aria-label="Open link"]')).not.toBeNull();
    expect(container.querySelector('a')).toBeNull();
    expect(container.textContent).toContain('Generate download link');

    const url = 'https://archive.s3.example.com/item?signature=fixture';
    const reveal = Promise.withResolvers<{ url: string }>();
    rpc.mockReturnValueOnce(reveal.promise);
    await act(async () => {
      copyButton.click();
      // The write must already have started while the click is active, without the vault result.
      expect(clipboard.write).toHaveBeenCalledTimes(1);
      reveal.resolve({ url });
    });
    const item = clipboard.write.mock.calls[0]![0][0]!;
    const blob = await item.items['text/plain'];
    expect(blob.type.split(';')[0]).toBe('text/plain');
    expect(await blob.text()).toBe(url);
    expect(clipboard.writeText).not.toHaveBeenCalled();

    clipboard.write.mockRejectedValueOnce(new Error(url));
    const denied = Promise.withResolvers<{ url: string }>();
    rpc.mockReturnValueOnce(denied.promise);
    await act(async () => copyButton.click());
    expect(container.querySelector('[role=alert]')?.textContent).toContain('Check clipboard permissions');
    expect(container.textContent).not.toContain(url);
    await act(async () => denied.reject(new Error('Vault closed')));
    expect(clipboard.writeText).not.toHaveBeenCalled();

    // Browsers without ClipboardItem can still use their older text API.
    Reflect.deleteProperty(globalThis, 'ClipboardItem');
    rpc.mockResolvedValueOnce({ url });
    await act(async () => copyButton.click());
    expect(clipboard.writeText).toHaveBeenCalledWith(url);
    expect(container.querySelector('[role=alert]')).toBeNull();

    await render(file, 'replacement');
    expect(container.querySelector('[role=alert]')?.textContent).toContain('select the object again');
    expect(container.textContent).not.toContain('Generate download link');
    expect(container.querySelector('a')).toBeNull();

    await render(null, 'current');
    await waitForRows(4);
    expect(container.textContent).toContain('archive/missing-key');
    expect(container.textContent).toContain('Unverified legacy target');
    expect(container.textContent).toContain('Forgetting them does not revoke the original links');
    expect(container.textContent).toContain('Earlier target');
    expect(container.querySelectorAll('button[aria-label="Revoke this link now"]')).toHaveLength(3);
    expect(container.querySelectorAll('button[aria-label="Forget this link"]')).toHaveLength(1);
    expect(container.querySelector('button[aria-label="Copy URL"], button[aria-label="Open link"], a')).toBeNull();

    await render({ ...file, key: 'guide.MDX', size: 1024 }, 'current');
    const button = (label: string) => [...container.querySelectorAll('button')].find(b => b.textContent?.trim() === label)!;
    const checkbox = () => container.querySelector<HTMLInputElement>('input[type=checkbox]');
    expect(checkbox()?.checked).toBe(true);
    expect(button('Generate preview link')).toBeDefined();
    await act(async () => checkbox()!.click());
    expect(button('Generate download link')).toBeDefined();
    await act(async () => button('Direct S3').click());
    expect(checkbox()).toBeNull();
    expect(button('Generate download link')).toBeDefined();
    await act(async () => button('Through this server').click());
    await act(async () => button('Write').click());
    expect(checkbox()).toBeNull();
    expect(button('Generate upload link')).toBeDefined();
  } finally {
    rpc.mockRestore();
    await act(async () => root.unmount());
    await db.close();
    await window.happyDOM.close();
    for (const key of Object.keys(globals)) {
      if (previous[key]) Object.defineProperty(globalThis, key, previous[key]);
      else Reflect.deleteProperty(globalThis, key);
    }
  }
});
