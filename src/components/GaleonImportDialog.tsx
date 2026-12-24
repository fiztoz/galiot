import { useCallback, useEffect, useRef, useState } from 'react';
import { BRAND } from '../branding';
import {
  AlertTriangle,
  CheckCircle2,
  FileJson,
  KeyRound,
  Loader2,
  ShieldCheck,
  Upload,
  X,
} from 'lucide-react';
import type { AppDB } from '../db/client';
import { useFocusTrap } from '../lib/useFocusTrap';
import { vaultService } from '../vault/vaultService';
import { insertSealedConnections } from '../vault/repository';
import {
  importGaleonFiles,
  previewGaleonFiles,
  type GaleonFilePreview,
  type GaleonFileResult,
  type GaleonKeylessConnection,
} from '../vault/galeonBatch';
import type { GaleonImportPreview, GaleonPreviewEntry, GaleonSkippedEntry } from '../vault/galeonImport';

interface GaleonImportDialogProps {
  db: AppDB;
  open: boolean;
  onClose: () => void;
  /** Called after a successful import so the list can refresh. */
  onImported?: (count: number) => void;
  /** Hands over connections that Galeon exported without keys, to be finished in the connection form. */
  onAddKeys: (connections: GaleonKeylessConnection[]) => void;
}

type Phase = 'choose' | 'preview' | 'done';

const PRIMARY_CLASS =
  'inline-flex items-center justify-center gap-1.5 px-3 py-2 text-xs font-medium rounded-lg bg-teal-600 hover:bg-teal-700 text-white transition-colors disabled:opacity-50 disabled:cursor-not-allowed';

const plural = (count: number, noun: string) => `${count} ${noun}${count === 1 ? '' : 's'}`;

/**
 * Imports one or more Galeon profile exports (`galeon.profiles`).
 *
 * Each file is handed to the vault worker, which parses it and encrypts the
 * credentials; the main thread only ever sees the redacted previews and the
 * sealed rows. State holds File handles, never file text: the worker reads the
 * handle per call, so plaintext keys are not parked in component state (where
 * devtools would happily show them).
 *
 * Files succeed or fail one by one. A file that cannot be read or saved is
 * listed with its reason, and the others are still imported.
 *
 * Galeon leaves keys out unless "Include secrets" was ticked. Those connections
 * are not an error: they are handed to the connection form for the user to
 * type the keys.
 */
export function GaleonImportDialog({ db, open, onClose, onImported, onAddKeys }: GaleonImportDialogProps) {
  const [phase, setPhase] = useState<Phase>('choose');
  const [busy, setBusy] = useState(false);
  const [previews, setPreviews] = useState<GaleonFilePreview[]>([]);
  const [results, setResults] = useState<GaleonFileResult[]>([]);
  const trapRef = useFocusTrap<HTMLDivElement>(open);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (open) {
      setPhase('choose');
      setBusy(false);
      setPreviews([]);
      setResults([]);
    }
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !busy) onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [busy, onClose, open]);

  const loadPreviews = useCallback(async (files: File[]) => {
    setBusy(true);
    try {
      const next = await previewGaleonFiles(files, (file) => vaultService.call('galeon.preview', { file }));
      setPreviews(next);
      setPhase(next.some((entry) => entry.status === 'ready') ? 'preview' : 'choose');
    } finally {
      setBusy(false);
    }
  }, []);

  const handleFiles = useCallback(
    (event: React.ChangeEvent<HTMLInputElement>) => {
      // Copied before the reset below, which empties the live FileList.
      const files = Array.from(event.target.files ?? []);
      event.target.value = '';
      if (files.length > 0) void loadPreviews(files);
    },
    [loadPreviews],
  );

  const handleImport = useCallback(async () => {
    setBusy(true);
    try {
      const next = await importGaleonFiles(previews, {
        prepare: (file, expectedHash) => vaultService.call('galeon.prepare', { file, expectedHash }),
        insert: (prepared) => insertSealedConnections(db, prepared.rows, prepared.generation),
      });
      setResults(next);
      setPhase('done');
      const count = countImported(next);
      if (count > 0) onImported?.(count);
    } finally {
      setBusy(false);
    }
  }, [db, onImported, previews]);

  if (!open) return null;

  const ready = previews.flatMap((entry) => (entry.status === 'ready' ? [entry] : []));
  const unreadable = previews.flatMap((entry) => (entry.status === 'failed' ? [entry] : []));
  const importable = ready.reduce((sum, { preview }) => sum + preview.importable.length, 0);
  const total = ready.reduce((sum, { preview }) => sum + preview.total, 0);
  const noteCount = ready.reduce(
    (sum, { preview }) => sum + [...preview.importable, ...preview.needsKeys]
      .reduce((notes, entry) => notes + entry.notes.length, 0),
    0,
  );
  const previewKeyless = ready.flatMap(({ fileName, preview }) => preview.needsKeys.map((entry) => ({ fileName, entry })));
  const resultKeyless = results.flatMap((result) =>
    result.status === 'done' ? result.needsKeys.map((entry) => ({ fileName: result.fileName, entry })) : []);
  const importedCount = countImported(results);
  const importedFiles = results.filter((entry) => entry.status === 'done' && entry.imported > 0).length;
  const anyFailed = results.some((entry) => entry.status === 'failed');

  return (
    <div
      className="fixed inset-0 z-50 bg-black/50 backdrop-blur-[2px] flex items-center justify-center p-4"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget && !busy) onClose();
      }}
    >
      <div
        ref={trapRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby="galeon-import-title"
        className="bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800 rounded-2xl shadow-2xl w-full max-w-xl max-h-[90vh] overflow-y-auto"
      >
        <div className="flex items-start justify-between gap-3 px-6 pt-6 pb-4 border-b border-zinc-100 dark:border-zinc-800">
          <div>
            <h2 id="galeon-import-title" className="text-lg font-semibold text-zinc-900 dark:text-zinc-50">
              Import from Galeon
            </h2>
            <p className="text-sm text-zinc-500 dark:text-zinc-400 mt-0.5">
              Reads one or more Galeon profile exports and brings their S3 connections across.
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            disabled={busy}
            className="p-2 -mr-2 -mt-1 rounded-lg text-zinc-500 hover:text-zinc-600 dark:hover:text-zinc-300 hover:bg-zinc-100 dark:hover:bg-zinc-800 transition-colors disabled:opacity-50"
            aria-label="Close import dialog"
          >
            <X size={18} />
          </button>
        </div>

        <div className="px-6 py-5 space-y-4">
          {phase === 'choose' && (
            <>
              <p className="text-sm text-zinc-600 dark:text-zinc-400 leading-relaxed">
                In Galeon, choose Export and tick <strong>Include secrets</strong> to bring the keys
                along. Without it, you type the keys here for each connection.
              </p>

              <button
                type="button"
                onClick={() => inputRef.current?.click()}
                disabled={busy}
                className="w-full flex flex-col items-center gap-2 py-8 rounded-xl border border-dashed border-zinc-300 dark:border-zinc-700 hover:border-teal-500 hover:bg-zinc-50 dark:hover:bg-zinc-800/40 transition-colors disabled:opacity-50"
              >
                {busy ? (
                  <Loader2 size={20} className="animate-spin text-teal-600" />
                ) : (
                  <FileJson size={20} className="text-zinc-500" />
                )}
                <span className="text-sm font-medium text-zinc-700 dark:text-zinc-300">
                  {busy ? 'Reading the files…' : 'Choose Galeon exports (.json)'}
                </span>
                {!busy && (
                  <span className="text-xs text-zinc-500 dark:text-zinc-400">You can select several files at once.</span>
                )}
              </button>

              <FailedFiles entries={unreadable} />
            </>
          )}

          {phase === 'preview' && (
            <>
              <div className="flex items-center gap-2 text-sm">
                <span className="font-medium text-zinc-900 dark:text-zinc-50">
                  {importable} of {plural(total, 'connection')}
                  {previews.length > 1 ? ` from ${plural(ready.length, 'file')}` : ''} ready to import
                </span>
                {ready.some(({ preview }) => preview.includesSecrets) && (
                  <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-amber-50 dark:bg-amber-950/40 text-amber-700 dark:text-amber-400 text-[11px] font-medium">
                    contains credentials
                  </span>
                )}
              </div>

              <FailedFiles entries={unreadable} />

              {ready.map(({ fileName, preview }, index) => (
                <FilePreview key={index} fileName={fileName} preview={preview} />
              ))}

              {noteCount > 0 && (
                <p className="flex items-start gap-2 text-[11px] text-zinc-500 dark:text-zinc-400 leading-relaxed">
                  <AlertTriangle size={13} className="flex-none mt-0.5 text-amber-500" />
                  <span>{plural(noteCount, 'field')} adjusted on import.</span>
                </p>
              )}

              <div className="flex items-center gap-2 pt-1">
                <button
                  type="button"
                  onClick={() => inputRef.current?.click()}
                  disabled={busy}
                  className="px-3 py-2 text-xs font-medium rounded-lg border border-zinc-300 dark:border-zinc-700 text-zinc-600 dark:text-zinc-300 hover:bg-zinc-50 dark:hover:bg-zinc-800 transition-colors disabled:opacity-50"
                >
                  Choose other files
                </button>
                {importable === 0 && previewKeyless.length > 0 ? (
                  <AddKeysButton count={previewKeyless.length} onClick={() => onAddKeys(previewKeyless)} />
                ) : (
                  <button
                    type="button"
                    onClick={() => void handleImport()}
                    disabled={busy || importable === 0}
                    className={`${PRIMARY_CLASS} flex-1`}
                  >
                    {busy ? <Loader2 size={13} className="animate-spin" /> : <Upload size={13} />}
                    {busy
                      ? 'Importing…'
                      : `Import ${plural(importable, 'connection')}`}
                  </button>
                )}
              </div>
            </>
          )}

          {phase === 'done' && (
            <div className="space-y-3">
              {importedCount > 0 ? (
                <p role="status" className="flex items-start gap-2 text-sm text-green-700 dark:text-green-400">
                  <CheckCircle2 size={16} className="flex-none mt-0.5" />
                  <span>
                    Imported {plural(importedCount, 'connection')}
                    {results.length > 1 ? ` from ${importedFiles} of ${plural(results.length, 'file')}` : ''} into your
                    vault.
                  </span>
                </p>
              ) : (
                <p role="status" className="flex items-start gap-2 text-sm text-amber-700 dark:text-amber-400">
                  <AlertTriangle size={16} className="flex-none mt-0.5" />
                  <span>No connections were imported.</span>
                </p>
              )}

              <ul className="space-y-2" aria-label="Result for each file">
                {results.map((entry, index) => (
                  <FileResult key={index} result={entry} />
                ))}
              </ul>

              <p className="flex items-start gap-2 text-[11px] text-zinc-500 dark:text-zinc-400 leading-relaxed">
                <ShieldCheck size={13} className="flex-none mt-0.5" />
                Each connection was sealed by the vault worker. The keys in the Galeon files are
                not stored in plaintext anywhere in {BRAND.name}.
              </p>

              {anyFailed && (
                <button
                  type="button"
                  onClick={() => inputRef.current?.click()}
                  disabled={busy}
                  className="w-full px-3 py-2 text-xs font-medium rounded-lg border border-zinc-300 dark:border-zinc-700 text-zinc-600 dark:text-zinc-300 hover:bg-zinc-50 dark:hover:bg-zinc-800 transition-colors disabled:opacity-50"
                >
                  Choose other files
                </button>
              )}
              {resultKeyless.length > 0 && (
                <div className="flex">
                  <AddKeysButton count={resultKeyless.length} onClick={() => onAddKeys(resultKeyless)} />
                </div>
              )}
              <button
                type="button"
                onClick={onClose}
                className={resultKeyless.length > 0
                  ? 'w-full px-3 py-2 text-xs font-medium rounded-lg border border-zinc-300 dark:border-zinc-700 text-zinc-600 dark:text-zinc-300 hover:bg-zinc-50 dark:hover:bg-zinc-800 transition-colors'
                  : `${PRIMARY_CLASS} w-full`}
              >
                Done
              </button>
            </div>
          )}

          <input
            ref={inputRef}
            type="file"
            multiple
            accept="application/json,.json"
            className="hidden"
            onChange={handleFiles}
            aria-label="Select Galeon profile exports"
          />
        </div>
      </div>
    </div>
  );
}

function countImported(results: readonly GaleonFileResult[]): number {
  return results.reduce((sum, entry) => sum + (entry.status === 'done' ? entry.imported : 0), 0);
}

/** Files that could not be read at all, each with its reason. */
function FailedFiles({ entries }: { entries: { fileName: string; error: string }[] }) {
  if (entries.length === 0) return null;
  return (
    <div
      role="alert"
      className="p-3 text-xs rounded-xl border border-red-200 dark:border-red-900/50 bg-red-50 dark:bg-red-950/40 text-red-700 dark:text-red-400"
    >
      <p className="flex items-center gap-1.5 font-medium">
        <AlertTriangle size={13} className="flex-none" />
        {plural(entries.length, 'file')} cannot be imported
      </p>
      <ul className="mt-1.5 space-y-1">
        {entries.map((entry, index) => (
          <li key={index} className="break-words">
            <span className="font-medium">{entry.fileName}</span>: {entry.error}
          </li>
        ))}
      </ul>
    </div>
  );
}

/** What one readable file would bring in, and what it would leave out. */
function FilePreview({ fileName, preview }: { fileName: string; preview: GaleonImportPreview }) {
  return (
    <section aria-label={fileName} className="space-y-2">
      <h3 className="flex items-center gap-1.5 text-xs font-medium text-zinc-600 dark:text-zinc-300">
        <FileJson size={13} className="flex-none text-zinc-500" />
        <span className="truncate" title={fileName}>{fileName}</span>
      </h3>

      <EntryList entries={preview.importable} />
      {preview.needsKeys.length > 0 && (
        <>
          <p className="flex items-center gap-1.5 text-xs font-medium text-amber-700 dark:text-amber-400">
            <KeyRound size={13} className="flex-none" />
            {plural(preview.needsKeys.length, 'connection')} exported without keys. You type them in the next step.
          </p>
          <EntryList entries={preview.needsKeys} />
        </>
      )}
      {preview.skipped.length > 0 && (
        <div className="rounded-xl border border-amber-200 dark:border-amber-900/50 bg-amber-50/60 dark:bg-amber-950/25 p-3">
          <p className="flex items-center gap-1.5 text-xs font-medium text-amber-800 dark:text-amber-300">
            <AlertTriangle size={13} />
            {preview.skipped.length} connection
            {preview.skipped.length === 1 ? '' : 's'} will be skipped
          </p>
          <ul className="mt-1.5 space-y-1">
            {preview.skipped.map((entry, index) => (
              <li key={index} className="text-[11px]">
                <span className="font-medium text-amber-800 dark:text-amber-300">
                  {entry.name}
                </span>
                <span className="text-amber-700/80 dark:text-amber-400/80">
                  {' — '}
                  {entry.reason}
                </span>
              </li>
            ))}
          </ul>
        </div>
      )}
      {preview.importable.length === 0 && preview.needsKeys.length === 0 && (
        <p className="text-sm text-zinc-500 dark:text-zinc-400">
          Nothing in this file can be imported.
        </p>
      )}
    </section>
  );
}

/** Secret-free details of connections: where each one points and what changed on import. */
function EntryList({ entries }: { entries: readonly GaleonPreviewEntry[] }) {
  if (entries.length === 0) return null;
  return (
    <ul className="divide-y divide-zinc-100 dark:divide-zinc-800 rounded-xl border border-zinc-200 dark:border-zinc-800">
      {entries.map((entry, index) => (
        <li key={index} className="px-3 py-2.5">
          <div className="flex items-center justify-between gap-3">
            <span className="text-sm font-medium text-zinc-900 dark:text-zinc-100 truncate">
              {entry.name}
            </span>
            <span className="text-[11px] px-2 py-0.5 rounded-full bg-zinc-100 dark:bg-zinc-800 text-zinc-500 dark:text-zinc-400 whitespace-nowrap">
              {entry.pathStyle ? 'path-style' : 'virtual-hosted'}
            </span>
          </div>
          <p className="mt-0.5 text-xs font-mono text-zinc-500 dark:text-zinc-400 truncate">
            {entry.endpoint} · {entry.bucket} · {entry.region}
          </p>
          {entry.notes.length > 0 && (
            <ul className="mt-1 space-y-0.5">
              {entry.notes.map((note) => (
                <li
                  key={note}
                  className="text-[11px] text-amber-600 dark:text-amber-400"
                >
                  {note}
                </li>
              ))}
            </ul>
          )}
        </li>
      ))}
    </ul>
  );
}

function AddKeysButton({ count, onClick }: { count: number; onClick: () => void }) {
  return (
    <button type="button" onClick={onClick} className={`${PRIMARY_CLASS} flex-1`}>
      <KeyRound size={13} />
      Enter keys for {plural(count, 'connection')}
    </button>
  );
}

function FileResult({ result }: { result: GaleonFileResult }) {
  if (result.status === 'failed') {
    return (
      <li className="text-xs text-red-700 dark:text-red-400 break-words">
        <span className="font-medium">{result.fileName}</span>: not imported. {result.error}
      </li>
    );
  }
  return (
    <li className="text-xs text-zinc-600 dark:text-zinc-300 break-words">
      <span className="font-medium">{result.fileName}</span>: {result.imported} imported
      {result.needsKeys.length > 0 && `, ${result.needsKeys.length} without keys`}
      {result.skipped.length > 0 && `, ${result.skipped.length} skipped`}
      <SkippedReasons entries={result.skipped} />
    </li>
  );
}

function SkippedReasons({ entries }: { entries: readonly GaleonSkippedEntry[] }) {
  if (entries.length === 0) return null;
  return (
    <ul className="mt-1 space-y-1">
      {entries.map((entry, index) => (
        <li key={index} className="text-[11px] text-zinc-500">
          <span className="font-medium">{entry.name}</span> — {entry.reason}
        </li>
      ))}
    </ul>
  );
}
