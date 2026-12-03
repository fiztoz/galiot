import { useCallback, useLayoutEffect, useRef, useState } from 'react';
import {
  type FolderRoute,
  folderHistoryDelta,
  markFolderEntry,
  navigateFolder,
  readFolderEntry,
  sameFolder,
} from './folderRoute';

type Entry = ReturnType<typeof readFolderEntry>;
type Pending = { kind: 'push'; route: FolderRoute | null } | { kind: 'traverse' };

export function useFolderNavigation() {
  const [route, setRoute] = useState(() => readFolderEntry(window).route);
  const [pending, setPending] = useState<Pending | null>(null);
  const [addressChanged, setAddressChanged] = useState(false);
  const accepted = useRef<Entry | null>(null);
  const observed = useRef<Entry | null>(null);
  const dirty = useRef(false);
  const previousFocus = useRef<HTMLElement | null>(null);
  const restoreFocus = useRef(false);

  const request = useCallback((next: Pending) => {
    previousFocus.current ??= document.activeElement as HTMLElement | null;
    setPending(next);
  }, []);

  useLayoutEffect(() => {
    if (pending || !restoreFocus.current) return;
    restoreFocus.current = false;
    if (previousFocus.current?.isConnected) previousFocus.current.focus({ preventScroll: true });
    previousFocus.current = null;
  }, [pending]);

  const accept = useCallback((entry: Entry) => {
    const marked = markFolderEntry(window, entry);
    observed.current = accepted.current = marked;
    setRoute(current => sameFolder(current, entry.route) ? current : entry.route);
    if (!restoreFocus.current) previousFocus.current = null;
    setPending(null);
    setAddressChanged(false);
  }, []);

  useLayoutEffect(() => {
    const sync = () => {
      const entry = readFolderEntry(window);
      const last = observed.current;
      // A fragment traversal may fire both popstate and hashchange.
      if (last?.url === entry.url &&
        last.position?.chain === entry.position?.chain && last.position?.index === entry.position?.index) return;
      observed.current = entry;
      if (dirty.current && accepted.current && !sameFolder(accepted.current.route, entry.route)) {
        request({ kind: 'traverse' });
      } else {
        accept(entry);
      }
    };
    sync();
    window.addEventListener('popstate', sync);
    window.addEventListener('hashchange', sync);
    return () => {
      window.removeEventListener('popstate', sync);
      window.removeEventListener('hashchange', sync);
    };
  }, [accept, request]);

  const navigate = useCallback((next: FolderRoute | null) => {
    if (dirty.current && accepted.current && !sameFolder(accepted.current.route, next)) {
      request({ kind: 'push', route: next });
    } else {
      navigateFolder(next);
    }
  }, [request]);

  const discard = useCallback(() => {
    if (!pending) return;
    const entry = readFolderEntry(window);
    dirty.current = false;
    if (pending.kind === 'traverse' || sameFolder(entry.route, pending.route)) {
      accept(entry);
    } else {
      setPending(null);
      navigateFolder(pending.route);
    }
  }, [accept, pending]);

  const stay = useCallback(() => {
    restoreFocus.current = true;
    setPending(null);
    if (pending?.kind !== 'traverse' || !accepted.current) return;
    const delta = folderHistoryDelta(readFolderEntry(window), accepted.current);
    if (delta) {
      // Move to the original entry, rather than pushing a duplicate or
      // replacing the Back/Forward destination. Both directions stay usable.
      window.history.go(delta);
    } else if (delta === null) {
      // Older browsers cannot recover the index of an unstamped entry.
      // Keep the draft open without rewriting an unrelated history entry.
      setAddressChanged(true);
    }
  }, [pending]);

  const setEditorDirty = useCallback((value: boolean) => { dirty.current = value; }, []);
  return { route, navigate, pending, discard, stay, setEditorDirty, addressChanged };
}
