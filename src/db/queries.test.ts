import { describe, expect, spyOn, test } from 'bun:test';
import { Glob } from 'bun';
import { join } from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import { live } from '@electric-sql/pglite/live';
import { pg_trgm } from '@electric-sql/pglite/contrib/pg_trgm';
import { runMigrations } from './migrations';
import type { AppDB, ConnectionRow } from './client';
import { replaceListing } from './objects';
import {
  buildObjectQuery,
  buildSubtreeSizeQuery,
  isFilterActive,
  EMPTY_FILTERS,
} from './queries';

const PROFILE_ID = '22222222-2222-4222-8222-222222222222';

async function seededDb() {
  const db = await PGlite.create(undefined, { extensions: { live, pg_trgm } });
  await runMigrations(db);

  const now = new Date().toISOString();
  await db.query(
    `INSERT INTO profiles
       (id, name, protocol, endpoint, region, bucket, path_style, encrypted_credentials, created_at, updated_at)
     VALUES ($1, 'test', 's3', 'https://s3.example.com', 'us-east-1', 'my-bucket', false, $2, $3, $4)`,
    [PROFILE_ID, JSON.stringify({ ciphertext: 'abc', iv: 'def' }), now, now],
  );

  const rows: [string, string, string, boolean, number, string, string | null][] = [
    ['small.txt', '', 'small.txt', false, 10, '2026-01-05T00:00:00.000Z', 'STANDARD'],
    ['big.bin', '', 'big.bin', false, 50_000_000, '2026-06-10T00:00:00.000Z', 'STANDARD_IA'],
    ['archive.zip', '', 'archive.zip', false, 900_000_000, '2025-02-01T00:00:00.000Z', 'GLACIER'],
    ['photos/', '', 'photos', true, 0, '', null],
    ['photos/a.jpg', 'photos/', 'a.jpg', false, 1_000, '2026-06-11T00:00:00.000Z', 'STANDARD'],
    ['photos/2025/', 'photos/', '2025', true, 0, '', null],
    [
      'photos/2025/deep.jpg',
      'photos/2025/',
      'deep.jpg',
      false,
      2_000,
      '2026-06-12T00:00:00.000Z',
      'STANDARD',
    ],
  ];

  for (const [key, prefix, filename, isDir, size, modified, storageClass] of rows) {
    await db.query(
      `INSERT INTO objects_cache
         (profile_id, bucket, key, prefix, filename, is_dir, size, last_modified, storage_class)
       VALUES ($1, 'my-bucket', $2, $3, $4, $5, $6, NULLIF($7, '')::timestamptz, $8)`,
      [PROFILE_ID, key, prefix, filename, isDir, size, modified, storageClass],
    );
  }

  return db;
}

async function runListQuery(
  db: PGlite,
  filters: Parameters<typeof buildObjectQuery>[0]['filters'],
  prefix = '',
): Promise<string[]> {
  const { query, params } = buildObjectQuery({
    profileId: PROFILE_ID,
    bucket: 'my-bucket',
    prefix,
    filters,
  });
  const res = await db.query<{ filename: string }>(query, params);
  return res.rows.map((r) => r.filename);
}

describe('buildObjectQuery', () => {
  test('browse mode lists the folder, folders first', async () => {
    const db = await seededDb();
    expect(await runListQuery(db, EMPTY_FILTERS)).toEqual([
      'photos',
      'archive.zip',
      'big.bin',
      'small.txt',
    ]);
    await db.close();
  });

  test('min-size filter excludes small objects', async () => {
    const db = await seededDb();
    const names = await runListQuery(db, { ...EMPTY_FILTERS, minSize: 1_000_000 });
    expect(names).toEqual(['archive.zip', 'big.bin']);
    await db.close();
  });

  test('date range filter uses inclusive bounds', async () => {
    const db = await seededDb();
    const names = await runListQuery(db, {
      ...EMPTY_FILTERS,
      modifiedAfter: '2026-06-10T00:00:00.000Z',
      modifiedBefore: '2026-06-11T00:00:00.000Z',
    });
    expect(names).toEqual(['big.bin']);
    await db.close();
  });

  test('storage class filter matches exactly', async () => {
    const db = await seededDb();
    expect(await runListQuery(db, { ...EMPTY_FILTERS, storageClass: 'GLACIER' })).toEqual([
      'archive.zip',
    ]);
    // Folder rows carry no storage class, so they never match a class filter.
    expect(await runListQuery(db, { ...EMPTY_FILTERS, storageClass: 'STANDARD' })).toEqual([
      'small.txt',
    ]);
    await db.close();
  });

  test('search spans all prefixes and escapes wildcards', async () => {
    const db = await seededDb();
    expect(await runListQuery(db, { ...EMPTY_FILTERS, search: 'jpg' })).toEqual([
      'a.jpg',
      'deep.jpg',
    ]);
    // A literal '%' must not act as a wildcard.
    expect(await runListQuery(db, { ...EMPTY_FILTERS, search: '%' })).toEqual([]);
    await db.close();
  });

  test('filters combine with a folder listing', async () => {
    const db = await seededDb();
    // photos/ has 2025/ (folder, 0 B) and a.jpg (1 000 B).
    expect(await runListQuery(db, { ...EMPTY_FILTERS, minSize: 900 }, 'photos/')).toEqual([
      'a.jpg',
    ]);
    expect(await runListQuery(db, { ...EMPTY_FILTERS, minSize: 1_500 }, 'photos/')).toEqual([]);
    await db.close();
  });

  test('positional parameters stay consistent as filters stack', async () => {
    const { query, params } = buildObjectQuery({
      profileId: PROFILE_ID,
      bucket: 'my-bucket',
      prefix: 'photos/',
      filters: {
        search: '',
        minSize: 1_000,
        modifiedAfter: '2026-01-01T00:00:00.000Z',
        modifiedBefore: '2027-01-01T00:00:00.000Z',
        storageClass: 'STANDARD',
      },
    });

    expect(params).toEqual([
      PROFILE_ID,
      'my-bucket',
      'photos/',
      1_000,
      '2026-01-01T00:00:00.000Z',
      '2027-01-01T00:00:00.000Z',
      'STANDARD',
    ]);
    expect((query.match(/\$\d/g) ?? []).length).toBe(7);
    expect(query.endsWith('ORDER BY is_dir DESC, filename ASC')).toBe(true);
  });

  test('isFilterActive reflects only filter inputs', () => {
    expect(isFilterActive(EMPTY_FILTERS)).toBe(false);
    expect(isFilterActive({ ...EMPTY_FILTERS, search: 'abc' })).toBe(false);
    expect(isFilterActive({ ...EMPTY_FILTERS, minSize: 0 })).toBe(true);
  });

  test('search works inside PGlite live.query without format() specifier errors', async () => {
    const db = await seededDb();
    const runLive = async (search: string): Promise<string[]> => {
      const { query, params } = buildObjectQuery({
        profileId: PROFILE_ID,
        bucket: 'my-bucket',
        prefix: '',
        filters: { ...EMPTY_FILTERS, search },
      });
      return await new Promise<string[]>((resolve, reject) => {
        void db.live
          .query<{ filename: string }>(query, params, (res) => {
            resolve(res.rows.map((r) => r.filename));
          })
          .then((sub) => sub.unsubscribe())
          .catch(reject);
      });
    };

    expect(await runLive('jpg')).toEqual(['a.jpg', 'deep.jpg']);
    expect(await runLive('%')).toEqual([]);
    await db.close();
  });
});

describe('replaceListing S3 folder markers', () => {
  test('skips 0-byte folder self-markers and upserts cleanly when entering a newly created folder', async () => {
    const db = await seededDb();
    const appDb = db as unknown as AppDB;

    await replaceListing(appDb, PROFILE_ID, 'my-bucket', '', {
      prefixes: ['e2e-temp/'],
      objects: [],
    });

    await replaceListing(appDb, PROFILE_ID, 'my-bucket', 'e2e-temp/', {
      prefixes: [],
      objects: [
        {
          key: 'e2e-temp/',
          size: 0,
          eTag: '"d41d8cd98f00b204e9800998ecf8427e"',
          lastModified: '2026-11-19T00:00:00.000Z',
          storageClass: 'STANDARD',
        },
        {
          key: 'e2e-temp/README-copy.md',
          size: 68,
          eTag: '"abc123"',
          lastModified: '2026-11-19T00:00:01.000Z',
          storageClass: 'STANDARD',
        },
      ],
    });

    expect(await runListQuery(db, EMPTY_FILTERS, '')).toEqual(['e2e-temp']);
    expect(await runListQuery(db, EMPTY_FILTERS, 'e2e-temp/')).toEqual(['README-copy.md']);
    await db.close();
  });
});

describe('buildSubtreeSizeQuery (recursive CTE)', () => {
  async function subtreeTotal(db: PGlite, rootKey: string): Promise<{ total: number; count: number }> {
    const { query, params } = buildSubtreeSizeQuery({
      profileId: PROFILE_ID,
      bucket: 'my-bucket',
      rootKey,
    });
    const res = await db.query<{ total: number | string; file_count: number | string }>(query, params);
    return {
      total: Number(res.rows[0]?.total ?? 0),
      count: Number(res.rows[0]?.file_count ?? 0),
    };
  }

  test('rolls up every nested level below the selected folder', async () => {
    const db = await seededDb();
    // photos/ contains a.jpg directly plus photos/2025/deep.jpg nested twice deep.
    expect(await subtreeTotal(db, 'photos/')).toEqual({ total: 3_000, count: 2 });
    await db.close();
  });

  test('rolls up a mid-tree folder', async () => {
    const db = await seededDb();
    expect(await subtreeTotal(db, 'photos/2025/')).toEqual({ total: 2_000, count: 1 });
    await db.close();
  });

  test('rolls up the bucket root', async () => {
    const db = await seededDb();
    // 10 + 50 000 000 + 900 000 000 + 1 000 + 2 000
    expect(await subtreeTotal(db, '')).toEqual({ total: 950_003_010, count: 5 });
    await db.close();
  });

  test('ignores sibling branches', async () => {
    const db = await seededDb();
    // Only deep.jpg lives under photos/2025/ — big.bin at root must not leak in.
    expect((await subtreeTotal(db, 'photos/2025/')).total).toBe(2_000);
    await db.close();
  });
});

describe('source hygiene', () => {
  test('no .ts, .tsx, or .sql file under src/ contains a NUL byte', async () => {
    const srcRoot = new URL('..', import.meta.url).pathname;
    const offenders: string[] = [];
    let checked = 0;

    for await (const file of new Glob('**/*.{ts,tsx,sql}').scan(srcRoot)) {
      checked += 1;
      const bytes = await Bun.file(join(srcRoot, file)).bytes();
      if (bytes.includes(0)) {
        offenders.push(`src/${file}`);
      }
    }

    expect(checked).toBeGreaterThan(0);
    expect(offenders).toEqual([]);
  });
});

describe('deletion planning', () => {
  test('a folder expands to its marker and every object beneath, counted once', async () => {
    const { mergeDeletion } = await import('./objects');
    const plan = mergeDeletion(['photos/', 'photos/a.jpg', 'notes.txt'], new Map([
      ['photos/', [{ key: 'photos/', size: 0 }, { key: 'photos/a.jpg', size: 5 }, { key: 'photos/2020/', size: 0 }, { key: 'photos/2020/b.jpg', size: 7 }]],
    ]));
    expect(plan.folders).toEqual(['photos/']);
    expect(plan.keys).toEqual(['photos/', 'photos/a.jpg', 'photos/2020/', 'photos/2020/b.jpg', 'notes.txt']);
    expect(plan.files).toBe(3);
    expect(plan.bytes).toBe(12);
  });

  test('forgetting a deleted folder drops every cached row beneath it, and nothing else', async () => {
    const { forgetCachedFolder } = await import('./objects');
    const db = await seededDb();
    try {
      await forgetCachedFolder(db as unknown as AppDB, { id: PROFILE_ID, bucket: 'my-bucket' } as ConnectionRow, 'photos/');
      const keys = (await db.query<{ key: string }>('SELECT key FROM objects_cache ORDER BY key')).rows.map(r => r.key);
      expect(keys).toEqual(['archive.zip', 'big.bin', 'small.txt']);
    } finally {
      await db.close();
    }
  });

  test('a listed key outside the folder aborts the plan', async () => {
    const { mergeDeletion } = await import('./objects');
    expect(() => mergeDeletion(['photos/'], new Map([['photos/', [{ key: 'other/x', size: 1 }]]]))).toThrow('outside');
  });
});

describe('folder stats harvest', () => {
  test('a complete walk drops cached rows that S3 no longer has', async () => {
    const { harvestFolderStats } = await import('./objects');
    const { vaultService } = await import('../vault/vaultService');
    const db = await seededDb();
    const rpc = spyOn(vaultService, 'call').mockResolvedValue({
      directories: [],
      files: [{ key: 'photos/a.jpg', size: 1_000, lastModified: '2026-06-11T00:00:00.000Z', eTag: '"a"', storageClass: 'STANDARD' }],
      truncated: false,
      entryCount: 1,
    } as never);
    try {
      const profile = (await db.query<ConnectionRow>('SELECT * FROM profiles WHERE id = $1', [PROFILE_ID])).rows[0]!;
      await harvestFolderStats(db as unknown as AppDB, profile, 'photos/');
      const keys = (await db.query<{ key: string }>(
        `SELECT key FROM objects_cache WHERE starts_with(key, 'photos/') ORDER BY key`,
      )).rows.map(r => r.key);
      expect(keys).toEqual(['photos/', 'photos/a.jpg']);
    } finally {
      rpc.mockRestore();
      await db.close();
    }
  });
  test('a large walk is batched into objects_cache with the right prefix and filename', async () => {
    const { harvestFolderStats } = await import('./objects');
    const { vaultService } = await import('../vault/vaultService');
    const db = await seededDb();
    const directories = Array.from({ length: 300 }, (_, i) => `photos/d${i}/`);
    const files = Array.from({ length: 600 }, (_, i) => ({
      key: `photos/d${i % 300}/f${i}.jpg`,
      size: i + 1,
      lastModified: '2026-06-11T00:00:00.000Z',
      eTag: `"e${i}"`,
      storageClass: 'STANDARD',
    }));
    const rpc = spyOn(vaultService, 'call').mockResolvedValue({
      directories, files, truncated: false, entryCount: 900,
    } as never);
    try {
      const profile = (await db.query<ConnectionRow>('SELECT * FROM profiles WHERE id = $1', [PROFILE_ID])).rows[0]!;
      await harvestFolderStats(db as unknown as AppDB, profile, 'photos/');
      const dirs = (await db.query<{ key: string; prefix: string; filename: string }>(
        `SELECT key, prefix, filename FROM objects_cache WHERE is_dir AND key LIKE 'photos/d%/'`,
      )).rows;
      expect(dirs).toHaveLength(300);
      expect(dirs.every(r => r.key === `photos/${r.filename}/`)).toBe(true);
      const rows = (await db.query<{ key: string; prefix: string; filename: string; size: string }>(
        `SELECT key, prefix, filename, size FROM objects_cache WHERE NOT is_dir AND key LIKE 'photos/d%/f%.jpg'`,
      )).rows;
      expect(rows).toHaveLength(600);
      const f599 = rows.find(r => r.key === 'photos/d299/f599.jpg')!;
      expect(f599.prefix).toBe('photos/d299/');
      expect(f599.filename).toBe('f599.jpg');
      expect(Number(f599.size)).toBe(600);
    } finally {
      rpc.mockRestore();
      await db.close();
    }
  });

  test('a truncated walk keeps rows it did not return', async () => {
    const { harvestFolderStats } = await import('./objects');
    const { vaultService } = await import('../vault/vaultService');
    const db = await seededDb();
    const rpc = spyOn(vaultService, 'call').mockResolvedValue({
      directories: [],
      files: [{ key: 'photos/a.jpg', size: 1_000, lastModified: '2026-06-11T00:00:00.000Z', eTag: '"a"', storageClass: 'STANDARD' }],
      truncated: true,
      entryCount: 1,
    } as never);
    try {
      const profile = (await db.query<ConnectionRow>('SELECT * FROM profiles WHERE id = $1', [PROFILE_ID])).rows[0]!;
      const others = `SELECT key FROM objects_cache
         WHERE starts_with(key, 'photos/') AND key <> 'photos/' AND key <> 'photos/a.jpg' ORDER BY key`;
      const before = (await db.query<{ key: string }>(others)).rows.map(r => r.key);
      expect(before.length).toBeGreaterThan(0);
      await harvestFolderStats(db as unknown as AppDB, profile, 'photos/');
      const after = (await db.query<{ key: string }>(others)).rows.map(r => r.key);
      expect(after).toEqual(before);
    } finally {
      rpc.mockRestore();
      await db.close();
    }
  });
});
