export interface FolderRoute {
  accountId: string;
  prefix: string;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function parseFolderRoute(hash: string): FolderRoute | null {
  const match = /^#\/folder\/([^/]+)\/([^/]*)$/.exec(hash);
  if (!match || !UUID.test(match[1]!)) return null;
  try {
    return { accountId: match[1]!.toLowerCase(), prefix: decodeURIComponent(match[2]!) };
  } catch {
    return null;
  }
}

export function folderHref(accountId: string, prefix: string, pathname = ''): string {
  return `${pathname}#/folder/${accountId}/${encodeURIComponent(prefix)}`;
}

export function folderCrumbs(prefix: string): { name: string; path: string }[] {
  const crumbs = [];
  let start = 0;
  for (let slash = prefix.indexOf('/'); slash !== -1; slash = prefix.indexOf('/', start)) {
    crumbs.push({ name: prefix.slice(start, slash) || '/', path: prefix.slice(0, slash + 1) });
    start = slash + 1;
  }
  if (start < prefix.length) crumbs.push({ name: prefix.slice(start), path: prefix });
  return crumbs;
}

export function sameFolder(a: FolderRoute | null, b: FolderRoute | null): boolean {
  return a?.accountId === b?.accountId && a?.prefix === b?.prefix;
}

interface HistoryPosition {
  chain: string;
  index: number;
}

interface FolderEntry {
  url: string;
  route: FolderRoute | null;
  position: HistoryPosition | null;
}

const POSITION = 'galiotFolderPosition';

function storedPosition(browser: Window): HistoryPosition | null {
  const value = browser.history.state?.[POSITION];
  return typeof value?.chain === 'string' && Number.isSafeInteger(value.index) ? value : null;
}

export function readFolderEntry(browser: Window): FolderEntry {
  // The Navigation API also knows the direction of entries we didn't create
  // (e.g. a user-edited fragment). Older browsers use our pushState markers.
  const index = (browser as Window & { navigation?: { currentEntry?: { index: number } } })
    .navigation?.currentEntry?.index;
  const { pathname, search, hash } = browser.location;
  return {
    url: `${pathname}${search}${hash}`,
    route: parseFolderRoute(hash),
    position: index !== undefined && index >= 0 ? { chain: 'navigation', index } : storedPosition(browser),
  };
}

export function markFolderEntry(browser: Window, entry: FolderEntry): FolderEntry & { position: HistoryPosition } {
  if (entry.position) return { ...entry, position: entry.position };
  const position = { chain: crypto.randomUUID(), index: 0 };
  browser.history.replaceState({ ...browser.history.state, [POSITION]: position }, '');
  return { ...entry, position };
}

export function folderHistoryDelta(from: FolderEntry, to: FolderEntry): number | null {
  if (!from.position || !to.position || from.position.chain !== to.position.chain) return null;
  return to.position.index - from.position.index;
}

export function navigateFolder(route: FolderRoute | null): void {
  const { pathname } = window.location;
  const url = route ? folderHref(route.accountId, route.prefix, pathname) : pathname;
  const entry = readFolderEntry(window);
  if (entry.url === url) return;
  const { position } = markFolderEntry(window, entry);
  window.history.pushState({ [POSITION]: { chain: position.chain, index: position.index + 1 } }, '', url);
  window.dispatchEvent(new PopStateEvent('popstate'));
}
