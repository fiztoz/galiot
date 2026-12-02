import { expect, spyOn, test } from 'bun:test';
import { Window } from 'happy-dom';
import { act } from 'react';
import { SharedMarkdown } from './SharedMarkdown';

// In-page `#anchor` links (TOC, "back to top") must not rewrite `location.hash`,
// which in the shared view holds the read-grant token. They scroll instead.
test('clicking an in-page anchor keeps the shared grant and does not refetch', async () => {
  const token = 'a'.repeat(43);
  const window = new Window({ url: 'https://example.com/?view=markdown#' + token });
  const globals = { window, document: window.document, IS_REACT_ACT_ENVIRONMENT: true };
  const previous = Object.getOwnPropertyDescriptors(globalThis);
  Object.assign(globalThis, globals);
  const { createRoot } = await import('react-dom/client');
  const container = document.createElement('div');
  document.body.appendChild(container); // scrollToAnchor resolves ids via document.getElementById
  const root = createRoot(container);
  const network = spyOn(globalThis, 'fetch').mockResolvedValue(new Response('# Title\n\n## 1. Headings\n\n[go](#1-headings)'));
  const scrolled = spyOn(window.HTMLElement.prototype, 'scrollIntoView' as never);
  try {
    await act(async () => root.render(<SharedMarkdown />));
    const before = network.mock.calls.length;
    const link = container.querySelector('a[href="#1-headings"]') as HTMLAnchorElement;
    expect(link).not.toBeNull();
    await act(async () => { link.click(); });
    expect(container.querySelector('article')).not.toBeNull(); // not "incomplete or invalid"
    expect(container.querySelector('[role=alert]')).toBeNull();
    expect(container.querySelector('[id="1-headings"]')).not.toBeNull();
    expect(network.mock.calls.length).toBe(before); // no refetch of the grant
    expect(scrolled).toHaveBeenCalled();
  } finally {
    act(() => root.unmount());
    network.mockRestore();
    scrolled.mockRestore();
    await window.happyDOM.close();
    for (const key of Object.keys(globals)) {
      if (previous[key]) Object.defineProperty(globalThis, key, previous[key]);
      else Reflect.deleteProperty(globalThis, key);
    }
  }
});
