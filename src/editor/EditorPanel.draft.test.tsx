import { expect, spyOn, test } from 'bun:test';
import { EditorView } from '@codemirror/view';
import { Window } from 'happy-dom';
import { act } from 'react';
import { EditorPanel } from './EditorPanel';
import type { AppDB, ConnectionRow, ObjectRow } from '../db/client';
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
