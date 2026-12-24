import { describe, expect, test } from 'bun:test';
import { importGaleonFiles, previewGaleonFiles, type GaleonFilePreview, type GaleonFileResult } from './galeonBatch';
import {
  MAX_IMPORT_FILE_BYTES,
  buildGaleonPreview,
  prepareGaleonImport,
  type GaleonImportPrepareResult,
} from './galeonImport';

const SECRET = 'super-secret';

function exportFile(fileName: string, names: string[], overrides: Record<string, unknown> = {}): File {
  return new File(
    [
      JSON.stringify({
        format: 'galeon.profiles',
        version: 1,
        includesSecrets: true,
        profiles: names.map((name) => ({
          name,
          protocol: 's3',
          endpoint: 'https://s3.example.com',
          region: 'us-east-1',
          accessKey: 'AKIAEXAMPLE',
          secretKey: SECRET,
          bucket: `${name}-bucket`,
          ...overrides,
        })),
      }),
    ],
    fileName,
    { type: 'application/json' },
  );
}

const preview = async (file: File) => buildGaleonPreview(await file.text());
const prepare = async (file: File, hash: string) =>
  prepareGaleonImport(await file.text(), hash, async () => ({ iv: 'iv', ciphertext: 'sealed' }));

/** Stands in for the database: one call per file, like one transaction per file. */
function store() {
  const saved: string[][] = [];
  const insert = async (prepared: GaleonImportPrepareResult) => {
    saved.push(prepared.rows.map((row) => row.name));
    return prepared.rows.length;
  };
  return { saved, insert };
}

const failure = (entry: GaleonFilePreview | GaleonFileResult | undefined) =>
  entry?.status === 'failed' ? entry.error : null;

describe('previewGaleonFiles', () => {
  test('previews every file in the order chosen, without key material', async () => {
    const previews = await previewGaleonFiles([exportFile('a.json', ['one', 'two']), exportFile('b.json', ['three'])], preview);
    expect(previews.map((entry) => [entry.fileName, entry.status])).toEqual([['a.json', 'ready'], ['b.json', 'ready']]);
    expect(previews.map((entry) => entry.status === 'ready' && entry.preview.importable.length)).toEqual([2, 1]);
    expect(JSON.stringify(previews)).not.toContain(SECRET);
  });

  test('a bad file is reported by name and does not stop the files after it', async () => {
    const previews = await previewGaleonFiles(
      [
        new File(['not json'], 'broken.json'),
        exportFile('good.json', ['one']),
        new File([], 'empty.json'),
        new File(['{"foo":1}'], 'other.json'),
      ],
      preview,
    );
    expect(previews.map((entry) => entry.status)).toEqual(['failed', 'ready', 'failed', 'failed']);
    expect(failure(previews[0])).toMatch(/not valid JSON/);
    expect(failure(previews[2])).toMatch(/empty/);
    expect(failure(previews[3])).toMatch(/profiles/);
  });

  test('a file over the limit is refused without being read', async () => {
    let reads = 0;
    const previews = await previewGaleonFiles(
      [new File([new Uint8Array(MAX_IMPORT_FILE_BYTES + 1)], 'huge.json')],
      async (file) => { reads++; return preview(file); },
    );
    expect(reads).toBe(0);
    expect(failure(previews[0])).toMatch(/5 MB per file/);
  });

  test('the same content chosen twice is previewed once', async () => {
    const previews = await previewGaleonFiles([exportFile('a.json', ['one']), exportFile('a (1).json', ['one'])], preview);
    expect(previews.map((entry) => entry.status)).toEqual(['ready', 'failed']);
    expect(failure(previews[1])).toBe('Same content as a.json, so it is imported only once.');
  });
});

describe('importGaleonFiles', () => {
  test('imports good files, keeps bad ones in the result and carries per-profile skips', async () => {
    const { saved, insert } = store();
    const previews = await previewGaleonFiles(
      [
        exportFile('a.json', ['one', 'two']),
        new File(['nope'], 'broken.json'),
        exportFile('sftp.json', ['tunnel'], { protocol: 'sftp' }),
        exportFile('b.json', ['three']),
        exportFile('keyless.json', ['four'], { accessKey: undefined, secretKey: undefined }),
      ],
      preview,
    );
    const results = await importGaleonFiles(previews, { prepare, insert });
    expect(saved).toEqual([['one', 'two'], [], ['three'], []]);
    expect(results).toEqual([
      { status: 'done', fileName: 'a.json', imported: 2, needsKeys: [], skipped: [] },
      { status: 'failed', fileName: 'broken.json', error: 'That file is not valid JSON.' },
      { status: 'done', fileName: 'sftp.json', imported: 0, needsKeys: [], skipped: [{ name: 'tunnel', reason: expect.stringContaining('SFTP') }] },
      { status: 'done', fileName: 'b.json', imported: 1, needsKeys: [], skipped: [] },
      { status: 'done', fileName: 'keyless.json', imported: 0, needsKeys: [expect.objectContaining({ name: 'four' })], skipped: [] },
    ]);
  });

  test('a file swapped after the preview fails alone', async () => {
    const { saved, insert } = store();
    const previews = await previewGaleonFiles([exportFile('a.json', ['one']), exportFile('b.json', ['two'])], preview);
    const swapped = previews.map((entry): GaleonFilePreview =>
      entry.status === 'ready' && entry.fileName === 'a.json'
        ? { ...entry, file: exportFile('a.json', ['someone-else']) }
        : entry);
    const results = await importGaleonFiles(swapped, { prepare, insert });
    expect(failure(results[0])).toMatch(/changed after the preview/);
    expect(saved).toEqual([['two']]);
  });

  test('a file that cannot be saved does not stop the next one', async () => {
    const { saved, insert } = store();
    const previews = await previewGaleonFiles([exportFile('a.json', ['one']), exportFile('b.json', ['two'])], preview);
    const results = await importGaleonFiles(previews, {
      prepare,
      insert: async (prepared) => {
        if (prepared.rows[0]?.name === 'one') throw new Error('disk full');
        return insert(prepared);
      },
    });
    expect(results.map((entry) => entry.status)).toEqual(['failed', 'done']);
    expect(failure(results[0])).toBe('disk full');
    expect(saved).toEqual([['two']]);
  });
});
