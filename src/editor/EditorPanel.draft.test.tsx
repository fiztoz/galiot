import { expect, spyOn, test } from 'bun:test';
import { undo } from '@codemirror/commands';
import { EditorView } from '@codemirror/view';
import { Window } from 'happy-dom';
import { act } from 'react';
import { EditorPanel } from './EditorPanel';
import { UpdateNotice } from '../components/UpdateNotice';
import { canReloadApp } from '../lib/appReload';
import type { AppDB, ConnectionRow, ObjectRow } from '../db/client';
import { folderHref } from '../lib/folderRoute';
import { useFolderNavigation } from '../lib/useFolderNavigation';
import { vaultService } from '../vault/vaultService';

test('Diff edits render in Markdown Preview and survive a failed save before revision-checked retry', async () => {
  const window = new Window();
  const globals = {
    window, document: window.document, navigator: window.navigator, MutationObserver: window.MutationObserver,
    HTMLElement: window.HTMLElement, Node: window.Node, Window: window.Window,
    getComputedStyle: window.getComputedStyle.bind(window), IS_REACT_ACT_ENVIRONMENT: true,
  };
  const previous = Object.getOwnPropertyDescriptors(globalThis);
  Object.assign(globalThis, globals);
  const { createRoot } = await import('react-dom/client');
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  const rpc = spyOn(vaultService, 'call');
  const baseline = { text: '# One\r\ntwo', size: 10, contentType: 'text/markdown', eTag: '"read"', conditionalPut: true };
  rpc.mockResolvedValueOnce(baseline).mockRejectedValueOnce(new Error('remote changed'))
    .mockResolvedValueOnce({ ...baseline, text: 'latest', eTag: '"reviewed"' }).mockResolvedValueOnce({ eTag: '"saved"' });
  const db = { query: async () => ({ rows: [{ encrypted_credentials: {} }] }) } as unknown as AppDB;
  const profile = { id: 'profile', bucket: 'archive', updated_at: '2026-01-01T00:00:00.000Z' } as ConnectionRow;
  const file = { key: 'doc.md', size: 10 } as ObjectRow;
  const button = (label: string) => [...container.querySelectorAll('button')].find(b => b.textContent?.trim() === label)!;
  const draft = () => EditorView.findFromDOM(container.querySelector('[aria-label="Local edits"]')!)!;
  try {
    await act(async () => { root.render(<EditorPanel db={db} profile={profile} file={file} onSaved={() => {}} onClose={() => {}} />); });
    // The Markdown grammar loads asynchronously on the first open.
    for (let i = 0; i < 100 && !button('Preview'); i++) {
      await act(async () => { await Bun.sleep(10); });
    }
    expect(button('Preview')).toBeDefined();
    await act(async () => { button('Diff').click(); });
    await act(async () => { draft().dispatch({ changes: { from: draft().state.doc.length, insert: ' **draft**' } }); });
    await act(async () => { button('Preview').click(); });
    expect(container.querySelector('article h1')?.textContent).toBe('One');
    expect(container.querySelector('article strong')?.textContent).toBe('draft');
    expect(container.querySelector('.cm-editor')).toBeNull();
    await act(async () => { button('Edit').click(); });
    expect(draft().state.sliceDoc()).toBe('# One\r\ntwo **draft**');
    await act(async () => { button('Save & upload').click(); });
    expect(container.textContent).toContain('remote changed');
    expect(button('Save & upload').disabled).toBe(false);
    expect(draft().state.sliceDoc()).toBe('# One\r\ntwo **draft**');
    await act(async () => { button('Compare with latest').click(); });
    expect(EditorView.findFromDOM(container.querySelector('[aria-label="Remote version"]')!)!.state.sliceDoc()).toBe('latest');
    await act(async () => { button('Save & upload').click(); });
    expect(rpc.mock.calls.at(-1)).toMatchObject(['s3.putText', { body: '# One\r\ntwo **draft**', eTag: '"reviewed"', contentType: 'text/markdown' }]);
    expect(button('Save & upload').disabled).toBe(true);
  } finally {
    act(() => root.unmount());
    rpc.mockRestore();
    await window.happyDOM.close();
    for (const name of Object.keys(globals)) {
      if (previous[name]) Object.defineProperty(globalThis, name, previous[name]);
      else Reflect.deleteProperty(globalThis, name);
    }
  }
});

test.each(['success', 'failure', 'replacement'] as const)('Back protects an undone draft during a deferred save (%s)', async outcome => {
  const accountId = '12345678-1234-4123-8123-123456789abc';
  const window = new Window({ url: `https://example.com/${folderHref(accountId, 'first/')}` });
  const lockSnapshot = Promise.withResolvers<{ held: [] }>();
  Object.defineProperty(window.navigator, 'locks', { value: { query: () => lockSnapshot.promise } });
  const reload = spyOn(window.location, 'reload').mockImplementation(() => {});
  const globals = {
    window, document: window.document, navigator: window.navigator, MutationObserver: window.MutationObserver,
    HTMLElement: window.HTMLElement, Node: window.Node, Window: window.Window,
    PopStateEvent: window.PopStateEvent, getComputedStyle: window.getComputedStyle.bind(window),
    IS_REACT_ACT_ENVIRONMENT: true,
    fetch: async () => Response.json({ build: 'b'.repeat(64) }),
  };
  const previous = Object.getOwnPropertyDescriptors(globalThis);
  Object.assign(globalThis, globals);
  const { createRoot } = await import('react-dom/client');
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  const rpc = spyOn(vaultService, 'call');
  const upload = Promise.withResolvers<{ eTag: string }>();
  const baseline = { text: 'A', size: 1, contentType: 'text/plain', eTag: '"read"', conditionalPut: true };
  rpc.mockResolvedValueOnce(baseline).mockReturnValueOnce(upload.promise);
  const db = { query: async () => ({ rows: [{ encrypted_credentials: {} }] }) } as unknown as AppDB;
  const profile = { id: accountId, bucket: 'archive', updated_at: '2026-01-01T00:00:00.000Z' } as ConnectionRow;
  let file = { key: 'doc.txt', size: 1 } as ObjectRow;
  const button = (label: string) => [...container.querySelectorAll('button')].find(b => b.textContent?.trim() === label);
  const draft = () => EditorView.findFromDOM(container.querySelector('.cm-editor')!)!;
  const refresh = () => button('Refresh to update')!.click();
  const meta = document.createElement('meta');
  meta.name = 'galiot-build';
  meta.content = 'a'.repeat(64);
  document.head.append(meta);
  let navigation!: ReturnType<typeof useFolderNavigation>;
  let closed = 0;
  let saved = 0;
  function Harness() {
    navigation = useFolderNavigation();
    return <>
      <UpdateNotice />
      {navigation.route?.prefix === 'second/' && <EditorPanel db={db} profile={profile} file={file}
        onClose={() => { closed += 1; }} onSaved={() => { saved += 1; }}
        onDirtyChange={navigation.setEditorDirty} navigationPending={!!navigation.pending} />}
      {navigation.pending && <button onClick={navigation.stay}>Keep editing</button>}
    </>;
  }
  try {
    await act(async () => root.render(<Harness />));
    await act(async () => navigation.navigate({ accountId, prefix: 'second/' }));
    // Start on a clean editor, then edit while the transfer check is pending.
    await act(async () => refresh());
    await act(async () => draft().dispatch({ changes: { from: 0, to: 1, insert: 'B' } }));
    await act(async () => lockSnapshot.resolve({ held: [] }));
    expect(container.querySelector('aside [role="alert"]')?.textContent).toContain('unsaved editor changes');
    expect(reload).not.toHaveBeenCalled();
    await act(async () => {
      const save = button('Save & upload')!;
      save.click();
      save.click();
    });
    expect(rpc).toHaveBeenCalledTimes(2);
    expect(rpc.mock.calls.at(-1)).toMatchObject(['s3.putText', { body: 'B', eTag: '"read"' }]);
    await act(async () => { expect(undo(draft())).toBe(true); });
    expect(draft().state.sliceDoc()).toBe('A');
    expect(container.textContent).not.toContain('unsaved changes');
    expect(button('Save & upload')!.disabled).toBe(true);
    const unload = () => window.dispatchEvent(new window.Event('beforeunload', { cancelable: true }));
    expect(unload()).toBe(false);
    await act(async () => refresh());
    expect(container.querySelector('aside [role="alert"]')?.textContent).toContain('wait for any save to finish');
    expect(reload).not.toHaveBeenCalled();

    await act(async () => window.history.back());
    expect(navigation.pending?.kind).toBe('traverse');
    expect(navigation.route?.prefix).toBe('second/');
    expect(draft().state.sliceDoc()).toBe('A');
    await act(async () => { button('Keep editing')!.click(); });
    expect(window.location.hash).toBe(folderHref(accountId, 'second/'));
    expect(navigation.pending).toBeNull();
    expect(draft().state.sliceDoc()).toBe('A');

    await act(async () => { (container.querySelector('[aria-label="Close editor"]') as HTMLButtonElement).click(); });
    expect(closed).toBe(0);
    expect(button('Discard')).toBeDefined();
    await act(async () => { button('Keep editing')!.click(); });

    if (outcome === 'success') {
      await act(async () => upload.resolve({ eTag: '"saved"' }));
      expect(saved).toBe(1);
      expect(draft().state.sliceDoc()).toBe('A');
      expect(container.textContent).toContain('unsaved changes');
      expect(button('Save & upload')!.disabled).toBe(false);
      await act(async () => window.history.back());
      expect(navigation.pending?.kind).toBe('traverse');
      await act(async () => { button('Keep editing')!.click(); });
      rpc.mockResolvedValueOnce({ eTag: '"restored"' });
      await act(async () => { button('Save & upload')!.click(); });
      expect(rpc.mock.calls.at(-1)).toMatchObject(['s3.putText', { body: 'A', eTag: '"saved"' }]);
    } else if (outcome === 'replacement') {
      const nextUpload = Promise.withResolvers<{ eTag: string }>();
      rpc.mockResolvedValueOnce({ ...baseline, text: 'C', eTag: '"second-read"' }).mockReturnValueOnce(nextUpload.promise);
      file = { ...file, key: 'next.txt' };
      await act(async () => root.render(<Harness />));
      expect(draft().state.sliceDoc()).toBe('C');
      expect(unload()).toBe(true);
      await act(async () => draft().dispatch({ changes: { from: 0, to: 1, insert: 'D' } }));
      await act(async () => { button('Save & upload')!.click(); });
      expect(rpc.mock.calls.at(-1)).toMatchObject(['s3.putText', { key: 'next.txt', body: 'D', eTag: '"second-read"' }]);
      await act(async () => { expect(undo(draft())).toBe(true); });
      await act(async () => upload.resolve({ eTag: '"stale"' }));
      expect(saved).toBe(0);
      expect(draft().state.sliceDoc()).toBe('C');
      expect(unload()).toBe(false);
      await act(async () => nextUpload.resolve({ eTag: '"next-saved"' }));
      expect(saved).toBe(1);
      expect(draft().state.sliceDoc()).toBe('C');
      expect(container.textContent).toContain('unsaved changes');
    } else {
      await act(async () => upload.reject(new Error('upload failed')));
      expect(saved).toBe(0);
      expect(draft().state.sliceDoc()).toBe('A');
      expect(container.textContent).toContain('upload failed');
      expect(container.textContent).not.toContain('unsaved changes');
      expect(button('Save & upload')!.disabled).toBe(true);
      expect(unload()).toBe(true);
      const href = window.location.href;
      expect(window.location.hash).toBe(folderHref(accountId, 'second/'));
      await act(async () => {
        refresh();
        refresh();
      });
      expect(reload).toHaveBeenCalledTimes(1);
      expect(window.location.href).toBe(href);
      await act(async () => window.history.back());
      expect(navigation.pending).toBeNull();
      expect(navigation.route?.prefix).toBe('first/');
    }
    await act(async () => root.render(null));
    expect(canReloadApp()).toBe(true);
  } finally {
    await act(async () => root.unmount());
    reload.mockRestore();
    rpc.mockRestore();
    await window.happyDOM.close();
    for (const name of Object.keys(globals)) {
      if (previous[name]) Object.defineProperty(globalThis, name, previous[name]);
      else Reflect.deleteProperty(globalThis, name);
    }
  }
});

test('closing with unsaved edits asks first; Escape keeps the draft, Discard closes', async () => {
  const window = new Window();
  const globals = {
    window, document: window.document, navigator: window.navigator, MutationObserver: window.MutationObserver,
    HTMLElement: window.HTMLElement, Node: window.Node, Window: window.Window, KeyboardEvent: window.KeyboardEvent,
    getComputedStyle: window.getComputedStyle.bind(window), IS_REACT_ACT_ENVIRONMENT: true,
  };
  const previous = Object.getOwnPropertyDescriptors(globalThis);
  Object.assign(globalThis, globals);
  const { createRoot } = await import('react-dom/client');
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  const rpc = spyOn(vaultService, 'call');
  rpc.mockResolvedValueOnce({ text: 'one', size: 3, contentType: 'text/plain', eTag: '"read"', conditionalPut: true });
  const db = { query: async () => ({ rows: [{ encrypted_credentials: {} }] }) } as unknown as AppDB;
  const profile = { id: 'profile', bucket: 'archive', updated_at: '2026-01-01T00:00:00.000Z' } as ConnectionRow;
  const file = { key: 'doc.txt', size: 3 } as ObjectRow;
  const button = (label: string) => [...container.querySelectorAll('button')].find(b => b.textContent?.trim() === label);
  const escape = () => window.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape' }));
  let closed = 0;
  try {
    await act(async () => { root.render(<EditorPanel db={db} profile={profile} file={file} onSaved={() => {}} onClose={() => { closed += 1; }} />); });
    const view = EditorView.findFromDOM(container.querySelector('.cm-editor')!)!;
    expect(button('Preview')).toBeUndefined();
    await act(async () => { view.dispatch({ changes: { from: view.state.doc.length, insert: '!' } }); });
    await act(async () => { escape(); });
    expect(closed).toBe(0);
    expect(button('Discard')).toBeDefined();
    await act(async () => { escape(); });
    expect(button('Discard')).toBeUndefined();
    expect(view.state.sliceDoc()).toBe('one!');
    await act(async () => { (container.querySelector('[aria-label="Close editor"]') as HTMLButtonElement).click(); });
    await act(async () => { button('Discard')!.click(); });
    expect(closed).toBe(1);
  } finally {
    act(() => root.unmount());
    rpc.mockRestore();
    await window.happyDOM.close();
    for (const name of Object.keys(globals)) {
      if (previous[name]) Object.defineProperty(globalThis, name, previous[name]);
      else Reflect.deleteProperty(globalThis, name);
    }
  }
});
