import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { PGlite } from '@electric-sql/pglite';
import { pg_trgm } from '@electric-sql/pglite/contrib/pg_trgm';
import { runMigrations } from './migrations';
import { listingCredentials, loadListing, loadNextListingPage } from './objects';
import { getSealedCredentials } from '../vault/repository';
import type { AppDB, ConnectionRow } from './client';
import type { ListObjectsResult } from '../s3/client';
import { vaultService } from '../vault/vaultService';

function page(key: string, next?: string): ListObjectsResult {
  return { objects: [{ key, size: 1, lastModified: '2025-01-01', eTag: '', storageClass: null }], prefixes: [], isTruncated: !!next, nextContinuationToken: next };
}

describe('durable one-page listing', () => {
  let db: PGlite;
  let app: AppDB;
  let profile: ConnectionRow;
  const original = vaultService.call;
  beforeAll(async () => {
    db = await PGlite.create(undefined, { extensions: { pg_trgm } });
    app = db as unknown as AppDB;
    await runMigrations(db);
  });
  afterAll(async () => { await db.close(); });
  beforeEach(async () => {
    await db.exec('DELETE FROM profiles');
    profile = (await db.query<ConnectionRow>(`INSERT INTO profiles
      (id,name,protocol,endpoint,region,bucket,path_style,encrypted_credentials,created_at,updated_at)
      VALUES ($1,'test','s3','https://s3.example.com','region','bucket',false,'{}',NOW(),NOW()) RETURNING *`, [crypto.randomUUID()])).rows[0]!;
  });
  afterEach(() => { vaultService.call = original; });
  const first = (signal?: AbortSignal) => loadListing(app, profile, '', signal);
  const more = (signal?: AbortSignal) => loadNextListingPage(app, profile, '', signal);
  const rows = async () => (await db.query('SELECT key, is_dir FROM objects_cache ORDER BY key')).rows;
  const state = async () => (await db.query('SELECT page_count, has_more, capped, malformed FROM listing_pages')).rows[0];
  function mockPages(fn: (token?: string) => Promise<ListObjectsResult> | ListObjectsResult) {
    vaultService.call = (async (op: string, params: { continuationToken?: string; maxKeys: number }) => {
      expect(op).toBe('s3.list');
      expect(params.maxKeys).toBe(1000);
      return fn(params.continuationToken);
    }) as typeof vaultService.call;
  }

  test('stale profile revision cannot read replacement credentials at the same timestamp', async () => {
    const revision = (await db.query<{ revision: string }>('SELECT xmin::text AS revision FROM profiles WHERE id = $1', [profile.id])).rows[0]!.revision;
    const snapshot = { ...profile, profile_revision: revision };
    const replacement = { iv: 'new-iv', ciphertext: 'new-ciphertext' };
    await db.query('UPDATE profiles SET encrypted_credentials = $1 WHERE id = $2', [JSON.stringify(replacement), profile.id]);

    await expect(listingCredentials(app, snapshot)).rejects.toThrow('connection was changed');
    mockPages(() => { throw new Error('stale listing must not fetch'); });
    await expect(loadListing(app, snapshot, '')).rejects.toThrow('connection was changed');
    await expect(getSealedCredentials(app, profile.id, revision)).rejects.toThrow('Connection not found');
    await expect(listingCredentials(app, profile)).resolves.toEqual(replacement);
    await expect(getSealedCredentials(app, profile.id)).resolves.toEqual(replacement);
    const current = (await db.query<{ revision: string }>('SELECT xmin::text AS revision FROM profiles WHERE id = $1', [profile.id])).rows[0]!.revision;
    expect(current).not.toBe(revision);
    await expect(listingCredentials(app, { ...profile, profile_revision: current })).resolves.toEqual(replacement);
    await expect(getSealedCredentials(app, profile.id, current)).resolves.toEqual(replacement);
  });

  test('refresh fetches once; a second caller resumes, deduplicates, and stops', async () => {
    const tokens: (string | undefined)[] = [];
    mockPages(token => {
      tokens.push(token);
      return token ? { ...page('folder/'), prefixes: ['new/'] } : { ...page('file', 'resume'), prefixes: ['folder/'] };
    });
    expect(await first()).toEqual({ total: 2, truncated: true, generation: expect.any(String) });
    expect(tokens).toEqual([undefined]);
    expect(await more()).toEqual({ total: 3, truncated: false });
    expect(await more()).toEqual({ total: 3, truncated: false });
    expect(tokens).toEqual([undefined, 'resume']);
    expect(await rows()).toContainEqual({ key: 'folder/', is_dir: true });
  });

  test('an append bound to an old generation or page does not contact the provider', async () => {
    mockPages(token => token ? page('second', 'next') : page('first', 'start'));
    const firstGeneration = (await first()).generation;
    const { generation } = await first();
    await more();
    let requests = 0;
    mockPages(() => { requests++; return page('third'); });
    for (const position of [{ generation: firstGeneration, page_count: 2 }, { generation, page_count: 1 }]) {
      await expect(loadNextListingPage(app, profile, '', undefined, position)).rejects.toThrow('Listing changed');
    }
    expect(requests).toBe(0);
  });

  test('stalled, missing and cyclic cursors leave an explicitly incomplete listing', async () => {
    for (const tokens of [['a', 'a'], ['a', 'b', 'a'], [undefined], ['bad\u0000token'], ['x'.repeat(4097)]]) {
      let i = 0;
      mockPages(() => ({ ...page(String(i), tokens[i++]), isTruncated: true }));
      await first();
      for (let n = 1; n < tokens.length; n++) await more();
      expect(await state()).toEqual({ page_count: tokens.length, has_more: false, capped: true, malformed: true });
      await more();
      expect(i).toBe(tokens.length);
    }
  });

  test('accepts a 4096-character continuation token', async () => {
    const token = 'x'.repeat(4096);
    mockPages(cursor => cursor === undefined ? page('first', token) : (expect(cursor).toBe(token), page('second')));
    await first();
    expect(await more()).toEqual({ total: 2, truncated: false });
  });

  test('invalid persisted cursor cannot replay page one', async () => {
    mockPages(() => page('first', 'valid'));
    await first();
    await db.exec("UPDATE listing_pages SET cursors = ARRAY[]::text[]");
    mockPages(() => { throw new Error('must not fetch'); });
    await expect(more()).rejects.toThrow('Invalid listing continuation token');
  });

  test('a provider offering page 21 stops at 20 with actual distinct row count', async () => {
    let calls = 0;
    mockPages(() => page('same', String(++calls)));
    await first();
    for (let i = 0; i < 20; i++) expect(await more()).toEqual({ total: 1, truncated: true });
    expect(calls).toBe(20);
    expect(await state()).toEqual({ page_count: 20, has_more: false, capped: true, malformed: false });
  });

  test('network, abort, and SQL failures preserve both the cache and resumable cursor', async () => {
    mockPages(() => page('original', 'resume'));
    await first();
    const progress = await state();
    mockPages(() => { throw new Error('opaque-cursor-in-provider-message'); });
    await expect(more()).rejects.toThrow('Failed to fetch the next listing page');
    await expect(first()).rejects.toThrow('opaque-cursor-in-provider-message');
    const controller = new AbortController();
    mockPages(() => { controller.abort(); return page('aborted'); });
    await expect(first(controller.signal)).rejects.toThrow();
    mockPages(() => ({ ...page('bad'), objects: [{ ...page('bad').objects[0]!, lastModified: 'not-a-date' }] }));
    await expect(first()).rejects.toThrow();
    expect(await state()).toEqual(progress);
    expect(await rows()).toEqual([{ key: 'original', is_dir: false }]);
    mockPages(token => { expect(token).toBe('resume'); return page('final'); });
    await more();
  });

  test('overlapping refresh/refresh, append/refresh and append/append cannot splice old rows', async () => {
    for (const [slow, fast] of [[first, first], [more, first], [more, more]] as const) {
      mockPages(() => page('seed', 'same-cursor'));
      await first();
      const started = Promise.withResolvers<void>();
      const finish = Promise.withResolvers<ListObjectsResult>();
      mockPages(() => { started.resolve(); return finish.promise; });
      const pending = slow();
      await started.promise;
      mockPages(() => page('winner', 'fresh-cursor'));
      await fast();
      const saved = await state();
      finish.resolve(page('loser'));
      if (slow === first) await expect(pending).rejects.toThrow(/updated this listing/);
      else await expect(pending).resolves.toEqual({ total: (await rows()).length, truncated: true });
      expect(await rows()).not.toContainEqual({ key: 'loser', is_dir: false });
      expect(await state()).toEqual(saved);
    }
  });

  test('superseded append returns the latest progress, not its own or the first winner’s', async () => {
    mockPages(() => page('seed', 'one'));
    await first();
    const started = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<ListObjectsResult>();
    mockPages(() => { started.resolve(); return finish.promise; });
    const pending = more();
    await started.promise;
    mockPages(token => token === 'one' ? page('winner', 'two') : page('latest'));
    await more();
    await more();
    finish.resolve(page('loser', 'stale'));
    expect(await pending).toEqual({ total: 3, truncated: false });
    expect(await rows()).not.toContainEqual({ key: 'loser', is_dir: false });
  });

  test('a profile edit during append rejects the response before committing it', async () => {
    mockPages(() => page('old', 'resume'));
    await first();
    const started = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<ListObjectsResult>();
    mockPages(() => { started.resolve(); return finish.promise; });
    const pending = more();
    await started.promise;
    await db.exec("UPDATE profiles SET name = 'new identity'");
    finish.resolve(page('stale'));
    await expect(pending).rejects.toThrow(/Connection changed/);
    expect(await rows()).toEqual([{ key: 'old', is_dir: false }]);
    expect(await state()).toMatchObject({ page_count: 1 });
  });

  test('even a same-timestamp profile edit cannot resume the old cursor', async () => {
    let calls = 0;
    mockPages(() => { calls++; return page('seed', 'resume'); });
    await first();
    await db.exec("UPDATE profiles SET name = 'renamed'");
    profile = (await db.query<ConnectionRow>('SELECT * FROM profiles')).rows[0]!;
    await expect(more()).rejects.toThrow(/Refresh/);
    expect(calls).toBe(1);
    await db.exec('DELETE FROM profiles');
    expect(await state()).toBeUndefined();
  });
});
