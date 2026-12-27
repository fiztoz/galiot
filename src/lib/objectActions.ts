import {
  ArrowUp, Copy, Download, ExternalLink, Files, FolderPlus, FolderUp, Info, Link2, Pencil, RefreshCw, Trash2, Upload,
  type LucideIcon,
} from 'lucide-react';
import type { ObjectRow } from '../db/client';
import type { ShareTarget } from '../s3/links';

export type BusyAction = 'delete' | 'download' | 'stats' | null;

/** One entry of the right-click menu. Entries with a different `group` are kept apart by a line. */
export interface MenuAction {
  id: string;
  label: string;
  icon: LucideIcon;
  group: number;
  /** Shown greyed out, in its usual place. */
  disabled: boolean;
  /** This action is the one running now. */
  busy?: boolean;
  /** Makes the entry a real link that opens a new tab. */
  href?: string;
  run?: () => void;
}

export type ObjectActionId =
  'open' | 'open-tab' | 'share' | 'details' | 'download' | 'copy-to' | 'copy-uri' | 'exact-size' | 'delete';
export interface ObjectAction extends MenuAction { id: ObjectActionId }

export interface ObjectActionContext {
  busyAction: BusyAction;
  shareTarget: ShareTarget | undefined;
  folderLink: (row: ObjectRow) => string;
  open: (row: ObjectRow) => void;
  share: (row: ObjectRow, target: ShareTarget) => void;
  details: (row: ObjectRow) => void;
  download: (rows: ObjectRow[]) => void;
  copyTo: (row: ObjectRow) => void;
  copyUri: (rows: ObjectRow[]) => void;
  exactSize: (row: ObjectRow) => void;
  requestDelete: (rows: ObjectRow[]) => void;
}

/**
 * What can be done with these rows, in menu order. The right-click menu and the
 * selection bar both draw from this list, so they agree on what is allowed.
 * Folder or file is read from the row itself, not from a later cache lookup.
 */
export function objectActions(rows: ObjectRow[], context: ObjectActionContext): ObjectAction[] {
  const busy = context.busyAction !== null;
  const single = rows.length === 1 ? rows[0] : undefined;
  const actions: ObjectAction[] = [];

  if (single) {
    actions.push({ id: 'open', label: 'Open', icon: Pencil, group: 0, disabled: false, run: () => context.open(single) });
    if (single.is_dir) {
      actions.push({ id: 'open-tab', label: 'Open in new tab', icon: ExternalLink, group: 0, disabled: false,
        href: context.folderLink(single) });
    } else {
      const target = context.shareTarget;
      const shareable = target?.profile_id === single.profile_id && target.bucket === single.bucket ? target : undefined;
      actions.push(
        { id: 'share', label: 'Share', icon: Link2, group: 0, disabled: !shareable,
          run: () => { if (shareable) context.share(single, shareable); } },
        { id: 'details', label: 'Details', icon: Info, group: 0, disabled: false, run: () => context.details(single) },
      );
    }
  }

  actions.push({ id: 'download', label: 'Download', icon: Download, group: 1, disabled: busy,
    busy: context.busyAction === 'download', run: () => context.download(rows) });
  if (single) {
    actions.push({ id: 'copy-to', label: 'Copy to', icon: Files, group: 1, disabled: false, run: () => context.copyTo(single) });
  }
  actions.push({ id: 'copy-uri', label: 'Copy URI', icon: Copy, group: 1, disabled: busy || rows.length === 0,
    run: () => context.copyUri(rows) });
  if (single?.is_dir) {
    actions.push({ id: 'exact-size', label: 'Exact size', icon: ArrowUp, group: 1, disabled: busy,
      busy: context.busyAction === 'stats', run: () => context.exactSize(single) });
  }
  actions.push({ id: 'delete', label: 'Delete…', icon: Trash2, group: 2, disabled: busy || rows.length === 0,
    busy: context.busyAction === 'delete', run: () => context.requestDelete(rows) });
  return actions;
}

/** What can be done with the open folder itself: the menu on empty space. */
export function folderActions(context: {
  loading: boolean;
  uploadFiles: () => void;
  uploadFolder: () => void;
  newFolder: () => void;
  refresh: () => void;
}): MenuAction[] {
  return [
    { id: 'upload-files', label: 'Upload files', icon: Upload, group: 0, disabled: false, run: context.uploadFiles },
    { id: 'upload-folder', label: 'Upload folder', icon: FolderUp, group: 0, disabled: false, run: context.uploadFolder },
    { id: 'new-folder', label: 'New folder', icon: FolderPlus, group: 0, disabled: false, run: context.newFolder },
    { id: 'refresh', label: 'Refresh', icon: RefreshCw, group: 1, disabled: context.loading, run: context.refresh },
  ];
}
