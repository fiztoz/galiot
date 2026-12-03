import { expect, test } from 'bun:test';
import { Window } from 'happy-dom';
import { act, createElement } from 'react';
import { folderHref } from './folderRoute';
import { useFolderNavigation } from './useFolderNavigation';

const first = '12345678-1234-4123-8123-123456789abc';
const second = '22345678-1234-4123-8123-123456789abc';
const one = { accountId: first, prefix: 'a//' };
const two = { accountId: second, prefix: '' };

test('dirty Back and Forward keep the active profile until confirmed and restore the same entry on cancel', async () => {
  const browser = new Window({ url: `https://example.com/${folderHref(one.accountId, one.prefix)}` });
  const globals = { window: browser, document: browser.document, PopStateEvent: browser.PopStateEvent, IS_REACT_ACT_ENVIRONMENT: true };
  const previous = Object.fromEntries(Object.keys(globals).map(k => [k, Object.getOwnPropertyDescriptor(globalThis, k)]));
  Object.assign(globalThis, globals);
  const { createRoot } = await import('react-dom/client');
  const root = createRoot(document.createElement('div'));
  let current!: ReturnType<typeof useFolderNavigation>;
  function Harness() {
    current = useFolderNavigation();
    return null;
  }

  try {
    await act(async () => root.render(createElement(Harness)));
    expect(current.route).toEqual(one);
    current.setEditorDirty(true);

    await act(async () => current.navigate(two));
    expect(current.pending?.kind).toBe('push');
    expect(browser.history.length).toBe(1);
    await act(async () => current.stay());
    expect(current.pending).toBeNull();
    expect(browser.location.hash).toBe(folderHref(one.accountId, one.prefix));

    current.setEditorDirty(false);
    await act(async () => current.navigate(two));
    expect(current.route).toEqual(two);
    const length = browser.history.length;
    current.setEditorDirty(true);
    await act(async () => browser.history.back());
    expect(current.route).toEqual(two);
    expect(current.pending?.kind).toBe('traverse');
    await act(async () => current.stay());
    expect(browser.location.hash).toBe(folderHref(two.accountId, two.prefix));
    expect(current.route).toEqual(two);
    expect(current.pending).toBeNull();
    expect(browser.history.length).toBe(length);

    await act(async () => browser.history.back());
    await act(async () => current.discard());
    expect(current.route).toEqual(one);
    current.setEditorDirty(true);
    await act(async () => browser.history.forward());
    expect(current.route).toEqual(one);
    expect(current.pending?.kind).toBe('traverse');
    await act(async () => current.stay());
    expect(browser.location.hash).toBe(folderHref(one.accountId, one.prefix));
    expect(current.pending).toBeNull();
    expect(browser.history.length).toBe(length);
    await act(async () => browser.history.forward());
    await act(async () => current.discard());
    expect(current.route).toEqual(two);
    expect(browser.history.length).toBe(length);
  } finally {
    await act(async () => root.unmount());
    await browser.happyDOM.close();
    for (const [k, desc] of Object.entries(previous)) {
      if (desc) Object.defineProperty(globalThis, k, desc);
      else Reflect.deleteProperty(globalThis, k);
    }
  }
});
