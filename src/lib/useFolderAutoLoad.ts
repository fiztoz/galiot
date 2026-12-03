import { useEffectEvent, useLayoutEffect, useSyncExternalStore } from 'react';

const AUTO_LOAD_DELAY = 5000;
const STORAGE_KEY = 'galiot.folder-auto-load';
let unsavedPreference: boolean | undefined;

type DataConnection = EventTarget & { saveData?: boolean };
const connection = () => (window.navigator as Navigator & { connection?: DataConnection }).connection;

export function readFolderAutoLoad(): boolean {
  if (unsavedPreference !== undefined) return unsavedPreference;
  try {
    return window.localStorage.getItem(STORAGE_KEY) !== 'manual';
  } catch {
    return true;
  }
}

export function saveFolderAutoLoad(enabled: boolean) {
  try {
    window.localStorage.setItem(STORAGE_KEY, enabled ? 'auto' : 'manual');
    unsavedPreference = undefined;
  } catch {
    // Keep the preference for this document even when persistence is blocked.
    unsavedPreference = enabled;
  }
  // Native storage events only reach *other* documents.
  window.dispatchEvent(new window.Event(STORAGE_KEY));
}

function subscribePreference(onChange: () => void) {
  const onStorage = (event: StorageEvent) => {
    if (event.key === STORAGE_KEY || event.key === null) onChange();
  };
  window.addEventListener('storage', onStorage);
  window.addEventListener(STORAGE_KEY, onChange);
  return () => {
    window.removeEventListener('storage', onStorage);
    window.removeEventListener(STORAGE_KEY, onChange);
  };
}

export function useFolderAutoLoadPreference(): boolean {
  return useSyncExternalStore(subscribePreference, readFolderAutoLoad, () => true);
}

export function canAutoLoadInTab(): boolean {
  return document.visibilityState === 'visible' && document.hasFocus() &&
    window.navigator.onLine !== false && !connection()?.saveData;
}

/** A committed cursor gets one timer. Unrelated Explorer renders do not restart it. */
export function useFolderAutoLoad(pageKey: string | null, onDue: () => void) {
  const load = useEffectEvent(onDue);
  useLayoutEffect(() => {
    if (pageKey === null) return;
    let timer: number | undefined;
    const restart = () => {
      window.clearTimeout(timer);
      if (canAutoLoadInTab()) {
        timer = window.setTimeout(() => {
          if (canAutoLoadInTab()) load();
        }, AUTO_LOAD_DELAY);
      }
    };
    const network = connection();
    const events = ['focus', 'blur', 'online', 'offline'] as const;
    for (const event of events) window.addEventListener(event, restart);
    document.addEventListener('visibilitychange', restart);
    network?.addEventListener('change', restart);
    restart();
    return () => {
      window.clearTimeout(timer);
      for (const event of events) window.removeEventListener(event, restart);
      document.removeEventListener('visibilitychange', restart);
      network?.removeEventListener('change', restart);
    };
  }, [pageKey]);
}
