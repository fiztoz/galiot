import { expect, test } from 'bun:test';
import { Window } from 'happy-dom';
import { act } from 'react';
import { LocalPane } from './LocalPane';

test('a fresh onError callback on every render does not re-list the mounted folder', async () => {
  const window = new Window({ url: 'https://example.com' });
  let listings = 0;
  const handle = {
    kind: 'directory',
    name: 'downloads',
    async *[Symbol.asyncIterator]() {
      listings++;
      yield ['one.txt', { kind: 'file', name: 'one.txt', getFile: async () => ({ size: 1, lastModified: 0 }) }];
    },
  };
  Object.assign(window, { showDirectoryPicker: async () => handle });
  const globals = { window, document: window.document, navigator: window.navigator,
    HTMLElement: window.HTMLElement, Element: window.Element, Node: window.Node,
    SVGElement: window.SVGElement, getComputedStyle: window.getComputedStyle.bind(window),
    IS_REACT_ACT_ENVIRONMENT: true };
  const previous = Object.getOwnPropertyDescriptors(globalThis);
  for (const [key, value] of Object.entries(globals)) {
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
  }
  const { createRoot } = await import('react-dom/client');
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  const errors: string[] = [];
  const renderPane = () => act(async () => root.render(
    <LocalPane onDownloadToLocal={() => {}} onError={(message) => { errors.push(message); }} />,
  ));
  try {
    await renderPane();
    const choose = [...container.querySelectorAll('button')].find(b => b.textContent?.includes('Choose folder'))!;
    await act(async () => choose.click());
    for (let i = 0; i < 100 && !container.textContent!.includes('one.txt'); i++) {
      await act(async () => { await Bun.sleep(10); });
    }
    expect(container.textContent).toContain('one.txt');
    expect(listings).toBe(1);

    for (let i = 0; i < 3; i++) {
      await renderPane();
      await act(async () => { await Bun.sleep(10); });
    }
    expect(listings).toBe(1);
    expect(errors).toEqual([]);
  } finally {
    await act(async () => root.unmount());
    for (const key of Object.keys(globals)) {
      if (previous[key]) Object.defineProperty(globalThis, key, previous[key]);
      else Reflect.deleteProperty(globalThis, key);
    }
    await window.happyDOM.close();
  }
});
