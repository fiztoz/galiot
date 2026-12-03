import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { PGlite } from '@electric-sql/pglite';
import { pg_trgm } from '@electric-sql/pglite/contrib/pg_trgm';
import type { AppDB, ConnectionRow } from './client';
import { upsertListingRows } from './listingRows';
import { runMigrations } from './migrations';
import { replaceListing } from './objects';

const profileId = '11111111-1111-4111-8111-111111111111';
const bucket = 'my-bucket';
const prefix = 'photos/';
const lastModified = '2026-09-20T10:00:00.123456+02:00';
const object = (key: string, size = 1) => ({ key, size, lastModified, eTag: '"etag"', storageClass: null });

let db: PGlite;

beforeEach(async () => {
  db = await PGlite.create(undefined, { extensions: { pg_trgm } });
  await runMigrations(db);
  await db.query(`INSERT INTO profiles (id, name, protocol, endpoint, region, bucket, encrypted_credentials)
    VALUES ($1, 'test', 's3', 'https://s3.example.com', 'us-east-1', $2, $3)`,
  [profileId, bucket, JSON.stringify({ ciphertext: 'abc', iv: 'def' })]);
});

afterEach(async () => {
  await db.close();
});

function observeTransaction(afterQuery?: (sql: string) => void) {
  const sql: string[] = [];
  const transaction = db.transaction.bind(db);
  const spy = spyOn(db, 'transaction').mockImplementation((callback) => transaction(async (tx) => {
    const query = tx.query.bind(tx);
    spyOn(tx, 'query').mockImplementation(async <T>(...args: Parameters<typeof query>) => {
      sql.push(args[0]);
      const result = await query<T>(...args);
      afterQuery?.(args[0]);
      return result;
    });
    return callback(tx);
  }));
  return { sql, spy };
}

describe('batched objects_cache writes', () => {
  test('deduplicates within and across batch boundaries and uses bounded round trips in replaceListing', async () => {
    const unusual = `${prefix}q'\\\n💿?% --.txt`;
    const marker = `${prefix}album/`;
    const objects = [object(unusual), object(unusual, 2),
      ...Array.from({ length: 640 }, (_, i) => object(`${prefix}file-${i}`)),
      object(unusual, 4294967297), object(marker), object(prefix)];
    const { sql, spy } = observeTransaction();
    await replaceListing(db as unknown as AppDB, profileId, bucket, prefix,
      { objects, prefixes: [marker, marker] });
    expect(spy).toHaveBeenCalledTimes(1);
    expect(sql[0]).toContain('DELETE FROM objects_cache');
    expect(sql.slice(1).every((statement) => statement.includes('INSERT INTO objects_cache'))).toBe(true);
    expect(sql.length).toBeGreaterThan(2);
    expect(sql.length).toBeLessThan(10);
    expect((await db.query('SELECT count(*)::int AS count FROM objects_cache')).rows).toEqual([{ count: 642 }]);
    const { rows } = await db.query(`SELECT key, filename, is_dir, size::text, etag, storage_class, content_type,
        last_modified = $3::timestamptz AS exact_time FROM objects_cache WHERE key IN ($1, $2) ORDER BY is_dir`,
    [unusual, marker, lastModified]);
    expect(rows).toEqual([
      { key: unusual, filename: unusual.slice(prefix.length), is_dir: false, size: '4294967297',
        etag: '"etag"', storage_class: null, content_type: null, exact_time: true },
      { key: marker, filename: 'album', is_dir: true, size: '0', etag: null,
        storage_class: null, content_type: null, exact_time: null },
    ]);
  });

  test('splits long text parameters below the row-count limit', async () => {
    const { sql } = observeTransaction();
    const objects = Array.from({ length: 200 }, (_, i) => object(`${prefix}${'界'.repeat(330)}-${i}`));
    await replaceListing(db as unknown as AppDB, profileId, bucket, prefix, { objects, prefixes: [] });
    expect(sql).toHaveLength(2);
    const longObjects = [...objects, ...objects.slice(0, 55).map((entry) => object(entry.key + '界'))];
    sql.length = 0;
    await replaceListing(db as unknown as AppDB, profileId, bucket, prefix, { objects: longObjects, prefixes: [] });
    expect(sql).toHaveLength(3);
  });

  test('appends in either directory collision order and preserves legacy metadata on conflict', async () => {
    const dirFirst = `${prefix}dir-first/`;
    const fileFirst = `${prefix}file-first/`;
    const file = `${prefix}file`;
    await db.transaction(async (tx) => {
      await upsertListingRows(tx, profileId, bucket, prefix,
        { prefixes: [dirFirst], objects: [object(fileFirst), object(file)] });
      await tx.query(`UPDATE objects_cache SET storage_class = 'OLD', content_type = 'text/plain',
          metadata = '{"legacy": true}', tags = '{"old": "value"}' WHERE key IN ($1, $2)`, [fileFirst, file]);
      await upsertListingRows(tx, profileId, bucket, prefix,
        { prefixes: [fileFirst], objects: [object(dirFirst, 12), object(file, 13), object(prefix)] });
    });
    const { rows } = await db.query(`SELECT key, is_dir, size::text, etag, last_modified IS NOT NULL AS dated,
        storage_class, content_type, metadata, tags FROM objects_cache ORDER BY key`);
    expect(rows).toEqual([
      { key: dirFirst, is_dir: true, size: '0', etag: null, dated: false, storage_class: null,
        content_type: null, metadata: null, tags: null },
      { key: file, is_dir: false, size: '13', etag: '"etag"', dated: true, storage_class: null,
        content_type: null, metadata: { legacy: true }, tags: { old: 'value' } },
      { key: fileFirst, is_dir: true, size: '0', etag: '"etag"', dated: true, storage_class: 'OLD',
        content_type: 'text/plain', metadata: { legacy: true }, tags: { old: 'value' } },
    ]);
  });

  test('checks the snapshot before touching the old listing', async () => {
    await db.transaction((tx) => upsertListingRows(tx, profileId, bucket, prefix,
      { prefixes: [], objects: [object(`${prefix}old`)] }));
    const profile = (await db.query<ConnectionRow>('SELECT * FROM profiles WHERE id = $1', [profileId])).rows[0]!;
    const { sql } = observeTransaction();
    await expect(replaceListing(db as unknown as AppDB, profileId, bucket, prefix,
      { prefixes: [], objects: [object(`${prefix}new`)] }, undefined,
      { profile, sealed: { ciphertext: 'stale', iv: 'def' } })).rejects.toThrow(/credentials changed/);
    expect(sql).toHaveLength(1);
    expect(sql[0]).toContain('SELECT encrypted_credentials');
    expect((await db.query('SELECT key FROM objects_cache')).rows).toEqual([{ key: `${prefix}old` }]);
  });

  test('rolls back the delete and completed batch on abort before another batch', async () => {
    await db.transaction((tx) => upsertListingRows(tx, profileId, bucket, prefix,
      { prefixes: [], objects: [object(`${prefix}old`)] }));
    const controller = new AbortController();
    const reason = new Error('obsolete listing');
    const { sql } = observeTransaction((statement) => {
      if (statement.includes('INSERT INTO objects_cache')) controller.abort(reason);
    });
    const objects = Array.from({ length: 300 }, (_, i) => object(`${prefix}new-${i}`));
    await expect(replaceListing(db as unknown as AppDB, profileId, bucket, prefix, { prefixes: [], objects },
      controller.signal)).rejects.toBe(reason);
    expect(sql).toHaveLength(2);
    expect((await db.query('SELECT key FROM objects_cache')).rows).toEqual([{ key: `${prefix}old` }]);
  });
});
