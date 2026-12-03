import { describe, expect, test } from 'bun:test';
import { Window } from 'happy-dom';
import { folderCrumbs, folderHref, navigateFolder, parseFolderRoute } from './folderRoute';

const id = '12345678-1234-4123-8123-123456789abc';

describe('folder fragment routes', () => {
  test('preserves exact encoded S3 prefixes', () => {
    for (const prefix of ['', '/a//b/', '雪/100%/#?+/', 'a/../b/']) {
      expect(parseFolderRoute(`#/folder/${id}/${encodeURIComponent(prefix)}`)).toEqual({ accountId: id, prefix });
    }
  });

  test('history navigation omits query and unknown fragments without duplicate entries', async () => {
    const browser = new Window({ url: 'https://example.com/?ignored=secret#unknown' });
    const previousWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');
    const previousEvent = Object.getOwnPropertyDescriptor(globalThis, 'PopStateEvent');
    Object.assign(globalThis, { window: browser, PopStateEvent: browser.PopStateEvent });
    try {
      const route = { accountId: id, prefix: 'a//雪/#' };
      expect(folderHref(id, route.prefix, '/')).toBe(`/#/folder/${id}/a%2F%2F%E9%9B%AA%2F%23`);
      navigateFolder(route);
      expect(browser.location.search).toBe('');
      expect(parseFolderRoute(browser.location.hash)).toEqual(route);
      const length = browser.history.length;
      navigateFolder(route);
      expect(browser.history.length).toBe(length);
      navigateFolder(null);
      expect(browser.location.hash).toBe('');
    } finally {
      await browser.happyDOM.close();
      for (const [key, descriptor] of [['window', previousWindow], ['PopStateEvent', previousEvent]] as const) {
        if (descriptor) Object.defineProperty(globalThis, key, descriptor);
        else Reflect.deleteProperty(globalThis, key);
      }
    }
  });

  test('builds hrefs without browser globals and keeps empty or reserved segments literal', () => {
    const prefix = '/a//../雪#?%+/';
    const href = folderHref(id, prefix);
    expect(href).toBe(`#/folder/${id}/%2Fa%2F%2F..%2F%E9%9B%AA%23%3F%25%2B%2F`);
    expect(parseFolderRoute(href)).toEqual({ accountId: id, prefix });
    expect(parseFolderRoute(folderHref(id.toUpperCase(), ''))).toEqual({ accountId: id, prefix: '' });
    expect(folderCrumbs(prefix)).toEqual([
      { name: '/', path: '/' },
      { name: 'a', path: '/a/' },
      { name: '/', path: '/a//' },
      { name: '..', path: '/a//../' },
      { name: '雪#?%+', path: prefix },
    ]);
    expect(folderCrumbs('/')).toEqual([{ name: '/', path: '/' }]);
    expect(folderCrumbs('')).toEqual([]);
    expect(folderCrumbs('a/raw')).toEqual([{ name: 'a', path: 'a/' }, { name: 'raw', path: 'a/raw' }]);
  });

  test('rejects malformed, foreign and non-UUID routes', () => {
    for (const hash of ['', '#heading', `#/folder/${id}/bad%`, '#/folder/not-a-uuid/a', `#/folder/${id}/a/b`]) {
      expect(parseFolderRoute(hash)).toBeNull();
    }
  });
});
