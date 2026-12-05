import { useCallback, useEffect, useLayoutEffect, useRef, useState, type Dispatch, type RefObject, type SetStateAction } from 'react';
import { useLiveQuery } from '@electric-sql/pglite-react';
import type { AppDB } from '../db/client';
import { classifyConnectionFailure } from '../db/connectionDiagnostics';
import { applyUploadedKey, loadListing, loadNextListingPage } from '../db/objects';
import { canAutoLoadInTab, readFolderAutoLoad } from './useFolderAutoLoad';
import type { ProfileSnapshot } from './useExplorerBulkActions';

interface ListingPosition {
  generation: string;
  page_count: number;
}
interface ListingPage extends ListingPosition {
  has_more: boolean;
  capped: boolean;
  malformed: boolean;
  current_revision: boolean;
}
const samePage = (a: ListingPosition | null, b: ListingPosition | null) =>
  a !== null && b !== null && a.generation === b.generation && a.page_count === b.page_count;

/** More uploaded keys than this in one burst trigger one refresh instead of a request per key. */
const MAX_KEY_APPLIES = 20;

interface ListingPagesOptions {
  db: AppDB;
  profile: ProfileSnapshot;
  prefix: string;
  staleProfile: boolean;
  navigationPending: boolean | undefined;
  /** True while this workspace owns the connection snapshot it was mounted with. */
  activeWorkspace: RefObject<boolean>;
  /** Whether automatic paging is allowed right now; read when a page is about to be fetched. */
  autoLoadAllowed: RefObject<boolean>;
  setError: Dispatch<SetStateAction<string | null>>;
}

/** The folder listing: the live paging cursor, the network refresh, append paging and key-level updates. */
export function useListingPages({
  db, profile, prefix, staleProfile, navigationPending, activeWorkspace, autoLoadAllowed, setError,
}: ListingPagesOptions) {
  const [loading, setLoading] = useState(true);
  const [committedGeneration, setCommittedGeneration] = useState<string | null>(null);
  const [loadingPage, setLoadingPage] = useState<ListingPosition | null>(null);
  const [failedPage, setFailedPage] = useState<(ListingPosition & { message: string }) | null>(null);
  const nextRequestRef = useRef<{ page: ListingPosition; controller: AbortController } | null>(null);
  const [reloadNonce, setReloadNonce] = useState(0);
  /** A full refresh is running or about to start. Automatic triggers wait for it instead of aborting it. */
  const refreshing = useRef(true);
  const refreshQueued = useRef(false);
  const autoRefreshScheduled = useRef(false);
  /** Whether more than the first page is loaded, so a full refresh would drop rows. */
  const pagedListing = useRef(false);
  const keyUpdates = useRef<Promise<void>>(Promise.resolve());
  const pendingKeyApplies = useRef(0);
  const keyOverflow = useRef(false);
  const { id: profileId, bucket, endpoint, region, path_style: pathStyle, profile_revision: profileRevision } = profile;

  const listingPage = useLiveQuery<ListingPage>(
    `SELECT generation::text, page_count, has_more, capped, malformed, profile_revision = $4 AS current_revision
       FROM listing_pages WHERE profile_id = $1 AND bucket = $2 AND prefix = $3`,
    [profileId, bucket, prefix, profileRevision],
  )?.rows[0] ?? null;
  const stalePartial = listingPage && !listingPage.current_revision && (listingPage.has_more || listingPage.capped);
  // The live query can lag behind a successful refresh or show an old partial
  // cache after a failed one. Only resume at or beyond our committed refresh.
  const appendPage = listingPage?.current_revision && listingPage.has_more && !listingPage.capped && !listingPage.malformed &&
    committedGeneration !== null && BigInt(listingPage.generation) >= BigInt(committedGeneration) ? listingPage : null;
  const loadingNext = samePage(appendPage, loadingPage);
  const nextError = failedPage && samePage(appendPage, failedPage) ? failedPage.message : null;

  const paged = !!listingPage && (listingPage.page_count > 1 || listingPage.has_more);
  useEffect(() => {
    pagedListing.current = paged;
  }, [paged]);

  useLayoutEffect(() => {
    const pending = nextRequestRef.current;
    if (pending && !samePage(appendPage, pending.page)) {
      pending.controller.abort();
      nextRequestRef.current = null;
      setLoadingPage(null);
    }
    if (failedPage && !samePage(appendPage, failedPage)) setFailedPage(null);
  }, [appendPage, failedPage]);

  // Network refresh of the current folder (also runs on first mount).
  useEffect(() => {
    if (staleProfile) {
      refreshing.current = false;
      return;
    }
    const controller = new AbortController();
    let cancelled = false;
    refreshing.current = true;
    refreshQueued.current = false;
    nextRequestRef.current?.controller.abort();
    nextRequestRef.current = null;
    setLoadingPage(null);
    setFailedPage(null);
    setLoading(true);
    setCommittedGeneration(null);
    setError(null);

    loadListing(db, profile, prefix, controller.signal)
      .then(({ generation }) => {
        if (!cancelled) setCommittedGeneration(generation);
      })
      .catch(async (err: unknown) => {
        if (cancelled) return;
        // A raw `Failed to fetch` tells the user nothing; classify it so the
        // banner can say whether this is CORS, addressing or reachability.
        try {
          const diagnosis = await classifyConnectionFailure(profile, err);
          if (!cancelled) {
            setError(
              [diagnosis.detail, diagnosis.hint].filter(Boolean).join(' '),
            );
          }
        } catch {
          if (!cancelled) setError(err instanceof Error ? err.message : String(err));
        }
      })
      .finally(() => {
        if (cancelled) return;
        // Run exactly one more refresh for automatic triggers that arrived
        // meanwhile, even when this one failed.
        if (refreshQueued.current) {
          refreshQueued.current = false;
          setReloadNonce((n) => n + 1);
        } else {
          refreshing.current = false;
          setLoading(false);
        }
      });

    return () => {
      cancelled = true;
      controller.abort();
      nextRequestRef.current?.controller.abort();
      nextRequestRef.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [db, profileId, bucket, endpoint, region, pathStyle, prefix, profileRevision, reloadNonce, staleProfile]);

  const handleRefresh = useCallback(() => {
    nextRequestRef.current?.controller.abort();
    nextRequestRef.current = null;
    setLoadingPage(null);
    setFailedPage(null);
    setCommittedGeneration(null);
    setLoading(true);
    refreshing.current = true;
    setReloadNonce((n) => n + 1);
  }, []);

  /** Automatic refresh: never aborts one in flight; at most one more runs after it settles. */
  const autoRefresh = useCallback(() => {
    if (refreshing.current) {
      refreshQueued.current = true;
      return;
    }
    if (autoRefreshScheduled.current) return;
    // Several triggers in the same tick become one refresh.
    autoRefreshScheduled.current = true;
    queueMicrotask(() => {
      autoRefreshScheduled.current = false;
      if (refreshing.current) refreshQueued.current = true;
      else handleRefresh();
    });
  }, [handleRefresh]);

  /**
   * An upload or save changed one key. With several pages loaded, add just that
   * object so the loaded pages, scroll position and selection stay; otherwise,
   * or when that is not possible, refresh the folder.
   */
  const refreshForKey = useCallback((key: string) => {
    if (!pagedListing.current) {
      autoRefresh();
      return;
    }
    // A large burst would mean one HEAD request per file. Past the cap, drop
    // the queued key updates and run a single refresh instead.
    if (keyOverflow.current || pendingKeyApplies.current >= MAX_KEY_APPLIES) {
      keyOverflow.current = true;
      autoRefresh();
      return;
    }
    pendingKeyApplies.current += 1;
    keyUpdates.current = keyUpdates.current.then(async () => {
      try {
        if (keyOverflow.current) return;
        if (refreshing.current) return autoRefresh();
        if (!await applyUploadedKey(db, profile, prefix, key)) autoRefresh();
      } catch {
        autoRefresh();
      } finally {
        // Once the chain drains, later small uploads use the key path again.
        pendingKeyApplies.current -= 1;
        if (pendingKeyApplies.current === 0) keyOverflow.current = false;
      }
    });
  }, [db, profile, prefix, autoRefresh]);

  const loadMore = useCallback((automatic: boolean) => {
    if (!activeWorkspace.current || loading || navigationPending || !appendPage || nextRequestRef.current) return;
    const canFetch = automatic ? () => autoLoadAllowed.current && readFolderAutoLoad() && canAutoLoadInTab() : undefined;
    if (canFetch && !canFetch()) return;
    const controller = new AbortController();
    const request = { page: appendPage, controller };
    nextRequestRef.current = request;
    setLoadingPage(appendPage);
    setFailedPage(null);
    // Keep the request slot after success until the live query shows a new
    // cursor, so a click cannot race the commit and request the same page.
    void loadNextListingPage(db, profile, prefix, controller.signal, { ...appendPage, canFetch })
      .catch((err: unknown) => {
        if (nextRequestRef.current !== request || controller.signal.aborted) return;
        if (!(err instanceof DOMException && err.name === 'AbortError')) {
          setFailedPage({ ...appendPage, message: err instanceof Error ? err.message : String(err) });
        }
        nextRequestRef.current = null;
        setLoadingPage(null);
      });
  }, [db, profile, prefix, loading, navigationPending, appendPage, activeWorkspace, autoLoadAllowed]);

  return {
    listingPage, stalePartial, appendPage, loadingNext, nextError, loading, committedGeneration, nextRequestRef,
    handleRefresh, autoRefresh, refreshForKey, loadMore,
  };
}
