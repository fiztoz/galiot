import {
  MAX_IMPORT_FILE_BYTES,
  type GaleonImportPrepareResult,
  type GaleonImportPreview,
  type GaleonPreviewEntry,
  type GaleonSkippedEntry,
} from './galeonImport.ts';

/**
 * Importing several Galeon exports in one go.
 *
 * Each file stands on its own: a file that cannot be read or saved is reported
 * by name and never stops the others. Within one file the import stays all or
 * nothing, because `insertSealedConnections` runs one transaction per file.
 *
 * The vault calls are passed in, so this module holds no credentials: it sees
 * the redacted previews and the sealed rows, like the dialog does.
 */

/** The preview of one selected file, or why it cannot be imported. */
export type GaleonFilePreview =
  | { status: 'ready'; fileName: string; file: File; preview: GaleonImportPreview }
  | { status: 'failed'; fileName: string; error: string };

/** What happened to one selected file. */
export type GaleonFileResult =
  | {
      status: 'done';
      fileName: string;
      imported: number;
      /** Not saved yet: the export had no keys for these. */
      needsKeys: GaleonPreviewEntry[];
      skipped: GaleonSkippedEntry[];
    }
  | { status: 'failed'; fileName: string; error: string };

/** A connection to finish in the form, and the file it came from. */
export interface GaleonKeylessConnection {
  fileName: string;
  entry: GaleonPreviewEntry;
}

export interface GaleonImportSteps<P extends GaleonImportPrepareResult> {
  prepare: (file: File, expectedHash: string) => Promise<P>;
  /** Saves one file's rows in one transaction and returns how many were saved. */
  insert: (prepared: P) => Promise<number>;
}

const messageOf = (err: unknown): string => (err instanceof Error ? err.message : String(err));

/**
 * Previews every file in order. Never rejects because of one bad file.
 *
 * Files are read one at a time, so a large selection does not hold several
 * files' plaintext in the vault worker at once. A second copy of the same
 * content is refused, because importing it would only duplicate connections.
 */
export async function previewGaleonFiles(
  files: readonly File[],
  preview: (file: File) => Promise<GaleonImportPreview>,
): Promise<GaleonFilePreview[]> {
  const previews: GaleonFilePreview[] = [];
  const seen = new Map<string, string>();
  for (const file of files) {
    const fileName = file.name;
    try {
      if (file.size > MAX_IMPORT_FILE_BYTES) throw new Error('The Galeon import limit is 5 MB per file.');
      const result = await preview(file);
      const first = seen.get(result.contentHash);
      if (first !== undefined) throw new Error(`Same content as ${first}, so it is imported only once.`);
      seen.set(result.contentHash, fileName);
      previews.push({ status: 'ready', fileName, file, preview: result });
    } catch (err) {
      previews.push({ status: 'failed', fileName, error: messageOf(err) });
    }
  }
  return previews;
}

/** Imports every previewed file in order and reports each one, including those that failed the preview. */
export async function importGaleonFiles<P extends GaleonImportPrepareResult>(
  previews: readonly GaleonFilePreview[],
  { prepare, insert }: GaleonImportSteps<P>,
): Promise<GaleonFileResult[]> {
  const results: GaleonFileResult[] = [];
  for (const entry of previews) {
    if (entry.status === 'failed') {
      results.push(entry);
      continue;
    }
    const { fileName, file, preview } = entry;
    try {
      const prepared = await prepare(file, preview.contentHash);
      const imported = await insert(prepared);
      // `prepare` checked the file against the preview's hash, so its needsKeys still holds.
      results.push({ status: 'done', fileName, imported, needsKeys: preview.needsKeys, skipped: prepared.skipped });
    } catch (err) {
      results.push({ status: 'failed', fileName, error: messageOf(err) });
    }
  }
  return results;
}
