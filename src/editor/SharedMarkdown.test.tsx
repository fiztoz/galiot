import { expect, spyOn, test } from 'bun:test';
import { Window } from 'happy-dom';
import { act } from 'react';
import { SharedMarkdown } from './SharedMarkdown';

test('a recipient reads Markdown using only the grant, including failure and invalid-link states', async () => {
  const token = 'a'.repeat(43);
  const window = new Window({ url: 'https://example.com/?view=markdown#' + token });
  const globals = { window, document: window.document, IS_REACT_ACT_ENVIRONMENT: true };
  const previous = Object.getOwnPropertyDescriptors(globalThis);
  Object.assign(globalThis, globals);
  const { createRoot } = await import('react-dom/client');
  const container = document.createElement('div');
  const root = createRoot(container);
  const network = spyOn(globalThis, 'fetch').mockResolvedValueOnce(new Response([
    '# Release notes', '', '| File | Status |', '| --- | --- |', '| README | Ready |', '',
    '[Guide](https://example.com/guide)', '', '![Diagram](https://example.com/image.png)', '',
    '<iframe src="/"></iframe>',
  ].join('\n'))).mockResolvedValueOnce(new Response(null, { status: 404 }));
  async function changeFragment(hash: string) {
    await act(async () => {
      window.location.hash = hash;
      window.dispatchEvent(new window.Event('hashchange'));
    });
  }
  try {
    await act(async () => root.render(<SharedMarkdown />));
    const path = '/api/s3/media/' + token;
    expect(network).toHaveBeenCalledWith(path, expect.objectContaining({ credentials: 'omit', cache: 'no-store', redirect: 'error' }));
    expect(container.querySelector('a[download]')?.getAttribute('href')).toBe(path);
    expect(container.querySelector('article h1')?.textContent).toBe('Release notes');
    expect(container.querySelector('td')?.textContent).toBe('README');
    expect(container.querySelector('article a')?.getAttribute('href')).toBe('https://example.com/guide');
    expect(container.querySelector('iframe, img')).toBeNull();

    await changeFragment('https://s3.example.com/file');
    expect(container.querySelector('article')).toBeNull();
    expect(container.querySelector('[role=alert]')?.textContent).toContain('invalid');
    expect(network).toHaveBeenCalledTimes(1);
    await changeFragment('b'.repeat(43));
    expect(container.querySelector('[role=alert]')?.textContent).toContain('revoked');
  } finally {
    act(() => root.unmount());
    network.mockRestore();
    await window.happyDOM.close();
    for (const key of Object.keys(globals)) {
      if (previous[key]) Object.defineProperty(globalThis, key, previous[key]);
      else Reflect.deleteProperty(globalThis, key);
    }
  }
});
