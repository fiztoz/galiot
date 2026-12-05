import { useCallback, type Dispatch, type RefObject, type SetStateAction } from 'react';
import type { AppDB, ConnectionRow, ObjectRow } from '../db/client';
import { deleteKeys, forgetCachedFolder, harvestFolderStats, listingCredentials, planDeletion, profileConfig, type DeletionPlan } from '../db/objects';
import type { RemoteDropItem } from '../components/LocalPane';
import { hasWritePermission } from '../localfs/localDirectory';
import { isArchiveClass } from '../s3/client';
import { localFileExists, localFolder } from '../transfer/download';
import { transferManager } from '../transfer/manager';
import { underFolder } from '../transfer/paths';
import { vaultService } from '../vault/vaultService';

export type ProfileSnapshot = ConnectionRow & { profile_revision: string };
export interface DeleteSnapshot {
  profile: ProfileSnapshot;
  keys: string[];
  sizes: ReadonlyMap<string, number>;
}
export const CONNECTION_CHANGED = 'This connection changed. Select the objects again using the current settings.';

function partialDownloadMessage(queued: number, total: number, err: unknown): string {
  const reason = err instanceof Error ? err.message : String(err);
  return queued === 0 ? reason : `Queued ${queued} of ${total} downloads. The rest were not queued: ${reason}`;
}

interface ExplorerBulkActionsOptions {
  db: AppDB;
  profile: ProfileSnapshot;
  assertCurrentProfile: () => Promise<void>;
  /** Revision check for work that may outlive the view (bulk queueing). */
  assertProfileRevision: () => Promise<void>;
  assertNotLocked: (key: string) => Promise<void>;
  /** Shows a result in the view while it is live, else in the outer banner that survives navigation. */
  report: (kind: 'notice' | 'error', text: string) => void;
  activeWorkspace: RefObject<boolean>;
  mounted: RefObject<boolean>;
  selected: ReadonlySet<string>;
  setSelected: Dispatch<SetStateAction<ReadonlySet<string>>>;
  anchorKeyRef: RefObject<string | null>;
  singleDirKey: string;
  deleteSelection: DeleteSnapshot | null;
  deletionRef: RefObject<{ snapshot: DeleteSnapshot; plan?: DeletionPlan } | null>;
  closeDelete: () => void;
  setBusyAction: Dispatch<SetStateAction<'delete' | 'download' | 'stats' | null>>;
  setReplacePrompt: (prompt: {
    files: { key: string; size: number; name: string }[];
    handle: FileSystemDirectoryHandle;
    collisions: Set<string>;
    archived: number;
  } | null) => void;
  setError: Dispatch<SetStateAction<string | null>>;
  setNotice: Dispatch<SetStateAction<string | null>>;
}

/** Download, local download, delete, copy URI and folder-size handlers for the current selection. */
export function useExplorerBulkActions({
  db, profile, assertCurrentProfile, assertProfileRevision, assertNotLocked, report, activeWorkspace, mounted,
  selected, setSelected, anchorKeyRef, singleDirKey, deleteSelection, deletionRef, closeDelete, setBusyAction,
  setReplacePrompt, setError, setNotice,
}: ExplorerBulkActionsOptions) {
  const { id: profileId, bucket, endpoint, region, path_style: pathStyle, profile_revision: profileRevision } = profile;

  const handleDownload = useCallback(
    async (targets: ObjectRow[]) => {
      if (targets.length === 0) {
        setNotice('Select at least one file or folder to download.');
        return;
      }
      setNotice(null);
      try {
        const { files, archived } = await expandForDownload(
          targets.map((row) => ({
            key: row.key,
            size: row.size,
            name: row.filename,
            isDir: row.is_dir,
            storageClass: row.storage_class,
          })),
        );
        if (files.length === 0) {
          report('notice', 'Nothing to download in that selection.');
          return;
        }
        try {
          const { queued, failed } = await transferManager.enqueueDownloads(
            profile,
            files.map(file => ({ key: file.key, size: file.size, destination: { kind: 'staged' as const }, localPath: file.name })),
            { beforeEach: assertProfileRevision },
          );
          if (failed.length > 0) {
            report('error', partialDownloadMessage(queued.length, files.length, failed[0]!.error));
            return;
          }
        } catch (err) {
          report('error', partialDownloadMessage(0, files.length, err));
          return;
        }
        report('notice',
          `Queued ${files.length} download${files.length === 1 ? '' : 's'} — progress is in the transfer panel.` +
            (archived > 0
              ? ` ${archived} archived object${archived === 1 ? '' : 's'} included; if one fails, restore it from Details first.`
              : ''),
        );
      } catch (err) {
        report('error', err instanceof Error ? err.message : String(err));
      }
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [db, profileId, bucket, endpoint, region, pathStyle, profileRevision],
  );


  /**
   * Expands folders into one entry per object, keeping relative names so a
   * folder download preserves its structure. Archived objects are counted, not
   * hidden: the notice tells the user what may need a restore.
   */
  const expandForDownload = useCallback(
    async (
      entries: { key: string; size: number; name: string; isDir: boolean; storageClass: string | null }[],
    ) => {
      const files: { key: string; size: number; name: string }[] = [];
      const directories = new Set<string>();
      let archived = 0;
      const sealed = await listingCredentials(db, profile);
      const config = profileConfig(profile);
      for (const entry of entries) {
        if (!entry.isDir) {
          if (isArchiveClass(entry.storageClass)) archived += 1;
          files.push({ key: entry.key, size: entry.size, name: entry.name });
          continue;
        }
        const tree = await vaultService.call('s3.listTree', {
          profile: config,
          credentials: { sealed },
          prefix: entry.key,
        });
        for (const object of tree.objects) {
          if (object.key.endsWith('/') && object.size === 0) {
            directories.add(underFolder(entry.name, object.key, entry.key).replace(/\/$/, ''));
            continue;
          }
          if (isArchiveClass(object.storageClass)) archived += 1;
          files.push({
            key: object.key,
            size: object.size,
            name: underFolder(entry.name, object.key, entry.key),
          });
        }
      }
      return { files, directories, archived };
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [db, profileId, bucket, endpoint, region, pathStyle, profileRevision],
  );


  /** Queues the expanded download set once any overwrite prompt is settled. */
  const enqueueLocalDownloads = useCallback(
    async (
      files: { key: string; size: number; name: string }[],
      handle: FileSystemDirectoryHandle,
      collisions: Set<string>,
      archived: number,
    ) => {
      try {
        const { queued, failed } = await transferManager.enqueueDownloads(
          profile,
          files.map(file => ({
            key: file.key,
            size: file.size,
            destination: { kind: 'directory' as const, handle, filename: file.name, replace: collisions.has(file.name) },
            localPath: file.name,
          })),
          { beforeEach: assertProfileRevision },
        );
        if (failed.length > 0) {
          report('error', partialDownloadMessage(queued.length, files.length, failed[0]!.error));
          return;
        }
      } catch (err) {
        report('error', partialDownloadMessage(0, files.length, err));
        return;
      }
      report('notice',
        `Saving ${files.length} file${files.length === 1 ? '' : 's'} into the local folder…` +
          (archived > 0
            ? ` ${archived} archived object${archived === 1 ? '' : 's'} included; if one fails, restore it from Details first.`
            : ''),
      );
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [db, profileId, bucket, endpoint, region, pathStyle, profileRevision],
  );

  /** Saves dropped remote objects into the mounted local folder. */
  const handleDownloadToLocal = useCallback(
    async (items: (RemoteDropItem & { source?: string[] })[], handle: FileSystemDirectoryHandle | null) => {
      if (items.some(({ source }) => source?.[0] !== profileId || source?.[1] !== profileRevision)) {
        setError(CONNECTION_CHANGED);
        return;
      }
      if (!handle) {
        setError('Mount a folder with write access before saving files locally.');
        return;
      }
      if (!(await hasWritePermission(handle, true))) {
        setError('Write permission was denied for the local folder.');
        return;
      }

      try {
        const { files, directories, archived } = await expandForDownload(
          items.map((item) => ({
            key: item.key,
            size: item.size,
            name: item.name,
            isDir: item.is_dir === true,
            storageClass: item.storage_class ?? null,
          })),
        );
        await assertCurrentProfile();
        for (const directory of directories) await localFolder(handle, directory, true);
        const collisions = new Set<string>();
        const names = new Set<string>();
        for (const file of files) {
          if (names.has(file.name)) throw new Error(`Multiple objects have the local name ${file.name}. Download them separately.`);
          names.add(file.name);
          if (await localFileExists(handle, file.name)) collisions.add(file.name);
        }
        if (collisions.size) {
          setReplacePrompt({ files, handle, collisions, archived });
          return;
        }
        await enqueueLocalDownloads(files, handle, collisions, archived);
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
      }
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [db, profileId, bucket, endpoint, region, pathStyle, profileRevision, enqueueLocalDownloads],
  );


  const planSelectedDeletion = useCallback(async () => {
    const pending = deletionRef.current;
    if (!deleteSelection || pending?.snapshot !== deleteSelection) throw new Error(CONNECTION_CHANGED);
    await assertCurrentProfile();
    const plan = await planDeletion(db, deleteSelection.profile, deleteSelection.keys, deleteSelection.sizes);
    await assertCurrentProfile();
    if (deletionRef.current !== pending) throw new Error(CONNECTION_CHANGED);
    pending.plan = plan;
    return plan;
  }, [db, deleteSelection, assertCurrentProfile, deletionRef]);

  const handleDelete = useCallback(async (plan: DeletionPlan) => {
    const pending = deletionRef.current;
    if (!deleteSelection || pending?.snapshot !== deleteSelection || pending.plan !== plan) {
      throw new Error(CONNECTION_CHANGED);
    }
    setBusyAction('delete');
    setError(null);
    try {
      await assertCurrentProfile();
      const files = plan.keys.filter(key => !key.endsWith('/'));
      if (plan.folders.length === 0 && files[0] && files.length === 1) await assertNotLocked(files[0]);
      await assertCurrentProfile();
      if (deletionRef.current !== pending) throw new Error(CONNECTION_CHANGED);
      const result = await deleteKeys(db, deleteSelection.profile, plan.keys);
      // Cached subfolder rows only go once nothing under that folder failed.
      for (const folder of plan.folders) {
        if (!result.errors.some(e => e.key.startsWith(folder))) await forgetCachedFolder(db, profile, folder);
      }
      if (result.errors.length > 0) {
        report('error',
          `Some keys failed to delete: ${result.errors.slice(0, 20).map((e) => `${e.key} (${e.message})`).join(', ')}` +
            (result.errors.length > 20 ? ` and ${result.errors.length - 20} more` : ''),
        );
      } else {
        report('notice', `Deleted ${result.deleted.filter(key => !key.endsWith('/')).length.toLocaleString()} object(s).`);
      }
      // The rest is this view's own state, which is gone once it unmounts.
      if (activeWorkspace.current) {
        setSelected(new Set());
        anchorKeyRef.current = null;
        if (deletionRef.current === pending) closeDelete();
      }
    } finally {
      if (mounted.current) setBusyAction(null);
    }
  }, [db, deleteSelection, assertCurrentProfile, assertNotLocked, closeDelete, report, setSelected, anchorKeyRef, deletionRef, activeWorkspace, mounted, setBusyAction, setError]);

  const handleCopyUri = useCallback(async () => {
    const uriList = [...selected].map((key) => `s3://${bucket}/${key}`).join('\n');
    try {
      await navigator.clipboard.writeText(uriList);
      setNotice(`Copied ${selected.size} S3 URI${selected.size === 1 ? '' : 's'}.`);
    } catch {
      setNotice('Clipboard unavailable in this context.');
    }
  }, [bucket, selected, setNotice]);

  /** Walks the remote subtree so the roll-up becomes exact (cache-aware, capped). */
  const handleComputeFolderSize = useCallback(async () => {
    if (!singleDirKey) return;
    setBusyAction('stats');
    setError(null);
    try {
      const result = await harvestFolderStats(db, profile, singleDirKey);
      setNotice(
        result.truncated
          ? `Scanned ${result.entryCount.toLocaleString()} entries before the safety cap — the size shown is a lower bound.`
          : `Scanned ${result.entryCount.toLocaleString()} entries — exact subtree size computed.`,
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyAction(null);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [db, profileId, bucket, endpoint, region, pathStyle, singleDirKey]);

  return {
    handleDownload, enqueueLocalDownloads, handleDownloadToLocal,
    planSelectedDeletion, handleDelete, handleCopyUri, handleComputeFolderSize,
  };
}
