import type { TransferEvent } from './protocol';

/**
 * Calls `refresh` once, `delay` ms after the last upload into `prefix`. With
 * `refreshKey`, each uploaded key is reported once instead, so the caller can
 * add just that object to the listing rather than reloading it.
 */
export function scheduleListingRefresh(
  events: { subscribe(listener: (event: TransferEvent) => void): () => void },
  profileId: string, bucket: string, prefix: string, refresh: () => void, delay = 300,
  refreshKey?: (key: string) => void,
): () => void {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const keys = new Set<string>();
  const unsubscribe = events.subscribe(event => {
    if (event.type !== 'done' || !event.upload) return;
    const upload = event.upload;
    const parent = upload.key.slice(0, upload.key.lastIndexOf('/') + 1);
    if (upload.profileId !== profileId || upload.bucket !== bucket ||
        (parent !== prefix && upload.prefix !== prefix)) return;
    keys.add(upload.key);
    clearTimeout(timer);
    timer = setTimeout(() => {
      const pending = [...keys];
      keys.clear();
      if (refreshKey) for (const key of pending) refreshKey(key);
      else refresh();
    }, delay);
  });
  return () => {
    unsubscribe();
    clearTimeout(timer);
    keys.clear();
  };
}
