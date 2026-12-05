import type { AppDB, ConnectionRow } from './client';
import { MAX_BATCH_BYTES, MAX_BATCH_ROWS, textBytes, upsertListingRows } from './listingRows';
import { isValidListingToken } from '../s3/listingToken';
import type { EncryptedPayload } from '../vault/crypto';
import type { S3ProfileConfig } from '../vault/protocol';
import { vaultService } from '../vault/vaultService';
import { parseStoredHeaders } from '../s3/customHeaders';
import type { ListObjectsResult } from '../s3/client';
import { parseNetwork } from '../server/network';
import { getProxyToken } from '../server/session';

/** Safety cap: 20 pages × 1000 keys = 20 000 entries per folder view. */
const MAX_LIST_PAGES = 20;

export function profileConfig(profile: ConnectionRow): S3ProfileConfig {
  return {
    endpoint: profile.endpoint,
    region: profile.region,
    bucket: profile.bucket,
    pathStyle: profile.path_style,
    verifyEditorWrites: profile.verify_editor_writes === true,
    // Re-screened on the way out of the database, not just on the way in: the
    // column is cleartext and outlives upgrades, so a rule added later still has
    // to hold for rows written before it existed.
    headers: parseStoredHeaders(profile.custom_headers),
    network: parseNetwork(profile.network),
    proxyToken: getProxyToken(),
  };
}

interface ListingSnapshot {
  profile: ConnectionRow;
  sealed: EncryptedPayload;
}

/**
 * Read the credentials and verify their target in one snapshot, including
 * legacy JSONB strings. Every action uses this, not the bare sealed blob: if
 * another tab re-pointed the connection, the action must not pair the new
 * credentials with the endpoint and bucket this view still shows.
 */
export async function listingCredentials(db: Pick<AppDB, 'query'>, profile: ConnectionRow): Promise<EncryptedPayload> {
  const { rows } = await db.query<{ encrypted_credentials: EncryptedPayload | string; custom_headers: unknown; verify_editor_writes?: boolean }>(
    `SELECT encrypted_credentials, custom_headers, verify_editor_writes FROM profiles
      WHERE id = $1 AND bucket = $2 AND endpoint = $3 AND region = $4 AND path_style = $5
        AND date_trunc('milliseconds', updated_at) = $6
        AND ($7::text IS NULL OR xmin::text = $7)`,
    [profile.id, profile.bucket, profile.endpoint, profile.region, profile.path_style, new Date(profile.updated_at).toISOString(), profile.profile_revision ?? null],
  );
  const row = rows[0];
  if (!row || (row.verify_editor_writes === true) !== (profile.verify_editor_writes === true) ||
      JSON.stringify(parseStoredHeaders(row.custom_headers)) !== JSON.stringify(parseStoredHeaders(profile.custom_headers))) {
    throw new Error('This connection was changed in another tab. Refresh to use the current settings.');
  }
  return typeof row.encrypted_credentials === 'string' ? JSON.parse(row.encrypted_credentials) : row.encrypted_credentials;
}

async function verifyListingSnapshot(tx: Pick<AppDB, 'query'>, { profile, sealed }: ListingSnapshot): Promise<void> {
  const current = await listingCredentials(tx, profile);
  if (current.iv !== sealed.iv || current.ciphertext !== sealed.ciphertext) {
    throw new Error('Connection credentials changed while reading the listing. Refresh to use the current identity.');
  }
}

function lastSegment(key: string): string {
  const trimmed = key.endsWith('/') ? key.slice(0, -1) : key;
  const slash = trimmed.lastIndexOf('/');
  return slash === -1 ? trimmed : trimmed.slice(slash + 1);
}

/**
 * Replaces the cached listing for one prefix atomically, so the UI's live
 * query re-renders exactly once with fresh data.
 */
export async function replaceListing(
  db: AppDB,
  profileId: string,
  bucket: string,
  prefix: string,
  listing: Pick<ListObjectsResult, 'objects' | 'prefixes'>,
  signal?: AbortSignal,
  snapshot?: ListingSnapshot,
): Promise<void> {
  await db.transaction(async (tx) => {
    signal?.throwIfAborted();
    if (snapshot) await verifyListingSnapshot(tx, snapshot);
    await tx.query(
      `DELETE FROM objects_cache WHERE profile_id = $1 AND bucket = $2 AND prefix = $3`,
      [profileId, bucket, prefix],
    );

    await upsertListingRows(tx, profileId, bucket, prefix, listing, signal);
    signal?.throwIfAborted();
  });
}

interface PageState {
  generation: string;
  profile_revision: string;
  page_count: number;
  cursors: string[];
  has_more: boolean;
  capped: boolean;
}

const scopeSQL = 'profile_id = $1 AND bucket = $2 AND prefix = $3';

async function listingTotal(tx: Pick<AppDB, 'query'>, scope: string[]) {
  const { rows } = await tx.query<{ total: number }>(`SELECT count(*)::int AS total FROM objects_cache WHERE ${scopeSQL}`, scope);
  return rows[0]!.total;
}

async function profileRevision(tx: Pick<AppDB, 'query'>, id: string) {
  // Row version distinguishes edits even when updated_at has the same millisecond.
  const { rows } = await tx.query<{ revision: string }>('SELECT xmin::text AS revision FROM profiles WHERE id = $1', [id]);
  if (!rows[0]) throw new Error('Connection removed. Refresh the listing.');
  return rows[0].revision;
}

interface ExpectedListingPage {
  generation: string;
  page_count: number;
  canFetch?: () => boolean;
}

async function fetchListingPage(db: AppDB, profile: ConnectionRow, prefix: string, append: boolean, signal?: AbortSignal, expected?: ExpectedListingPage) {
  signal?.throwIfAborted();
  const scope = [profile.id, profile.bucket, prefix];
  const start = await db.transaction(async tx => {
    const sealed = await listingCredentials(tx, profile);
    const revision = await profileRevision(tx, profile.id);
    let previous: PageState | undefined;
    let generation: string;
    if (append) {
      const { rows } = await tx.query<PageState>(
        `SELECT generation::text, profile_revision, page_count, cursors, has_more, capped FROM listing_pages WHERE ${scopeSQL}`, scope,
      );
      previous = rows[0];
      if (!previous || previous.profile_revision !== revision) throw new Error('Listing changed. Refresh before loading more.');
      if (expected && (previous.generation !== expected.generation || previous.page_count !== expected.page_count)) {
        throw new Error('Listing changed. Use the current listing.');
      }
      if (!previous.has_more) return { done: { total: await listingTotal(tx, scope), truncated: previous.capped, generation: previous.generation } };
      generation = previous.generation;
    } else {
      // Order refreshes before network I/O, without touching the visible listing.
      generation = (await tx.query<{ id: string }>("SELECT nextval('listing_generation_seq')::text AS id")).rows[0]!.id;
    }
    return { previous, generation, sealed, revision };
  });
  signal?.throwIfAborted();
  if (start.done) return start.done;
  const { previous, generation, sealed, revision } = start;
  const history = previous?.cursors ?? [];
  if (previous && !isValidListingToken(history.at(-1))) {
    throw new Error('Invalid listing continuation token. Refresh the listing.');
  }
  if (expected?.canFetch && !expected.canFetch()) throw new DOMException('Automatic loading paused', 'AbortError');
  let page: ListObjectsResult;
  try {
    page = await vaultService.call('s3.list', {
      profile: profileConfig(profile), credentials: { sealed }, prefix, delimiter: '/', maxKeys: 1000,
      continuationToken: history.at(-1),
    });
  } catch (err) {
    signal?.throwIfAborted();
    // A gateway error can echo a query parameter containing the cursor.
    if (append) throw new Error('Failed to fetch the next listing page. Retry or refresh.');
    throw err;
  }
  signal?.throwIfAborted();
  const count = (previous?.page_count ?? 0) + 1;
  const next = page.nextContinuationToken;
  const malformed = page.isTruncated && (!isValidListingToken(next) || history.includes(next));
  const capped = page.isTruncated && (malformed || count === MAX_LIST_PAGES);
  const more = page.isTruncated && !capped;
  const cursors = more && next ? [...history, next] : [];

  return db.transaction(async tx => {
    signal?.throwIfAborted();
    await verifyListingSnapshot(tx, { profile, sealed });
    if (revision !== await profileRevision(tx, profile.id)) throw new Error('Connection changed. Refresh the listing.');
    // Page number uniquely identifies a cursor within one generation. Claim
    // it in the same transaction as the rows: only one in-flight append wins.
    const claimed = previous
      ? await tx.query(
          `UPDATE listing_pages SET page_count=$5, cursors=$6, has_more=$7, capped=$8, malformed=$9
           WHERE ${scopeSQL} AND generation=$4 AND page_count=($5::int-1) AND has_more RETURNING 1`,
          [...scope, generation, count, cursors, more, capped, malformed],
        )
      : await tx.query(
          `INSERT INTO listing_pages (profile_id,bucket,prefix,generation,page_count,cursors,has_more,capped,malformed,profile_revision)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
           ON CONFLICT (profile_id,bucket,prefix) DO UPDATE SET generation=EXCLUDED.generation,
             page_count=1, cursors=EXCLUDED.cursors, has_more=EXCLUDED.has_more, capped=EXCLUDED.capped,
             malformed=EXCLUDED.malformed, profile_revision=EXCLUDED.profile_revision
           WHERE listing_pages.generation < EXCLUDED.generation RETURNING 1`,
          [...scope, generation, count, cursors, more, capped, malformed, revision],
        );
    if (!claimed.rows.length) {
      // A newer page-one commit or append already owns this listing. For page
      // one that is success, not a failure: report the winner's generation.
      const { rows } = await tx.query<PageState>(
        `SELECT generation::text, profile_revision, page_count, cursors, has_more, capped FROM listing_pages WHERE ${scopeSQL}`, scope,
      );
      const current = rows[0];
      if (!current || current.profile_revision !== revision) {
        throw new Error(previous ? 'Listing changed. Refresh before loading more.' : 'Listing changed. Refresh the listing.');
      }
      return { total: await listingTotal(tx, scope), truncated: current.has_more || current.capped, generation: current.generation };
    }
    if (!previous) await tx.query(`DELETE FROM objects_cache WHERE ${scopeSQL}`, scope);
    await upsertListingRows(tx, profile.id, profile.bucket, prefix, page, signal);
    const total = await listingTotal(tx, scope);
    signal?.throwIfAborted();
    return { total, truncated: page.isTruncated, generation };
  });
}

/** Refresh only page one, preserving the committed view until success. */
export function loadListing(db: AppDB, profile: ConnectionRow, prefix: string, signal?: AbortSignal) {
  return fetchListingPage(db, profile, prefix, false, signal);
}

/** Resume the committed cursor, including a listing started in another tab. */
export async function loadNextListingPage(db: AppDB, profile: ConnectionRow, prefix: string, signal?: AbortSignal, expected?: ExpectedListingPage) {
  const { total, truncated } = await fetchListingPage(db, profile, prefix, true, signal, expected);
  return { total, truncated };
}

export interface DeletionPlan {
  /** Every key to delete: selected files, each folder's marker, and everything under each folder. */
  keys: string[];
  /** Selected folder prefixes, each ending in `/`. */
  folders: string[];
  /** Objects that will be removed, folder markers excluded. */
  files: number;
  bytes: number;
}

/** Pure: merges selected keys with the objects listed under each selected folder. */
export function mergeDeletion(
  selected: string[],
  trees: ReadonlyMap<string, readonly { key: string; size: number }[]>,
): DeletionPlan {
  const keys = new Set<string>();
  const folders: string[] = [];
  let files = 0;
  let bytes = 0;
  const count = (key: string, size: number) => {
    if (keys.has(key)) return;
    keys.add(key);
    if (!key.endsWith('/')) {
      files += 1;
      bytes += size;
    }
  };
  for (const key of selected) {
    if (!key.endsWith('/')) {
      count(key, 0);
      continue;
    }
    folders.push(key);
    // The marker may not exist as an object; S3 reports a missing key as deleted.
    count(key, 0);
    for (const object of trees.get(key) ?? []) {
      if (!object.key.startsWith(key)) throw new Error('The provider listed a key outside the selected folder.');
      count(object.key, object.size);
    }
  }
  return { keys: [...keys], folders, files, bytes };
}

/**
 * Lists everything a deletion of `selected` would remove. Folders are expanded
 * on the server (capped at 10 000 objects per folder), so the user confirms
 * the real count before anything is deleted.
 */
export async function planDeletion(
  db: AppDB,
  profile: ConnectionRow,
  selected: string[],
  sizes: ReadonlyMap<string, number> = new Map(),
): Promise<DeletionPlan> {
  const trees = new Map<string, { key: string; size: number }[]>();
  const folders = selected.filter(key => key.endsWith('/'));
  if (folders.length) {
    const sealed = await listingCredentials(db, profile);
    for (const prefix of folders) {
      const tree = await vaultService.call('s3.listTree', {
        profile: profileConfig(profile), credentials: { sealed }, prefix,
      });
      trees.set(prefix, tree.objects);
    }
  }
  const plan = mergeDeletion(selected, trees);
  for (const key of selected) if (!key.endsWith('/')) plan.bytes += sizes.get(key) ?? 0;
  return plan;
}

/**
 * Adds one just-written object to the cached listing of `prefix` without
 * touching the rows of the other loaded pages. A key inside a subfolder adds
 * that subfolder's directory row. Returns false when nothing was applied (the
 * key is outside `prefix`, or the listing was never committed for this profile
 * revision), so the caller can fall back to a full refresh.
 */
export async function applyUploadedKey(db: AppDB, profile: ConnectionRow, prefix: string, key: string): Promise<boolean> {
  if (!key.startsWith(prefix) || key === prefix) return false;
  const sealed = await listingCredentials(db, profile);
  const rest = key.slice(prefix.length);
  const slash = rest.indexOf('/');
  let listing: Pick<ListObjectsResult, 'objects' | 'prefixes'>;
  if (slash !== -1) {
    listing = { objects: [], prefixes: [prefix + rest.slice(0, slash + 1)] };
  } else {
    const meta = await vaultService.call('s3.head', { profile: profileConfig(profile), credentials: { sealed }, key });
    const modified = new Date(meta.lastModified);
    listing = {
      objects: [{
        key, size: meta.contentLength, eTag: meta.eTag, storageClass: meta.storageClass,
        // HEAD reports an HTTP date; the cache stores the ISO form a listing returns.
        lastModified: (Number.isNaN(modified.getTime()) ? new Date() : modified).toISOString(),
      }],
      prefixes: [],
    };
  }
  const scope = [profile.id, profile.bucket, prefix];
  return db.transaction(async tx => {
    await verifyListingSnapshot(tx, { profile, sealed });
    const { rows } = await tx.query<{ profile_revision: string }>(
      `SELECT profile_revision FROM listing_pages WHERE ${scopeSQL}`, scope,
    );
    if (!rows[0] || rows[0].profile_revision !== await profileRevision(tx, profile.id)) return false;
    await upsertListingRows(tx, profile.id, profile.bucket, prefix, listing);
    return true;
  });
}

/** Drops cached rows under a folder whose every object was confirmed deleted. */
export async function forgetCachedFolder(db: AppDB, profile: ConnectionRow, prefix: string): Promise<void> {
  await db.query(
    'DELETE FROM objects_cache WHERE profile_id = $1 AND bucket = $2 AND starts_with(key, $3)',
    [profile.id, profile.bucket, prefix],
  );
}

/** Deletes keys from the bucket, then drops their cached rows. */
export async function deleteKeys(
  db: AppDB,
  profile: ConnectionRow,
  keys: string[],
): Promise<{ deleted: string[]; errors: { key: string; code: string; message: string }[] }> {
  const sealed = await listingCredentials(db, profile);
  const result: { deleted: string[]; errors: { key: string; code: string; message: string }[] } = { deleted: [], errors: [] };
  for (let i = 0; i < keys.length; i += 1000) {
    const batch = keys.slice(i, i + 1000);
    const response = await vaultService.call('s3.delete', {
      profile: profileConfig(profile), credentials: { sealed }, keys: batch,
    });
    const deleted = new Set(response.deleted);
    const failed = new Map(response.errors.map(error => [error.key, error]));
    const confirmed = batch.filter(key => deleted.has(key) && !failed.has(key));
    if (confirmed.length) {
      await db.transaction(async tx => {
        // A listing request that started before this deletion may still carry
        // these keys. Moving each affected folder to a newer generation makes
        // that older commit lose its claim instead of re-inserting them.
        await tx.query(
          `UPDATE listing_pages SET generation = nextval('listing_generation_seq')
            WHERE profile_id = $1 AND bucket = $2
              AND EXISTS (SELECT 1 FROM unnest($3::text[]) AS deleted(key) WHERE starts_with(deleted.key, listing_pages.prefix))`,
          [profile.id, profile.bucket, confirmed],
        );
        await tx.query(
          'DELETE FROM objects_cache WHERE profile_id = $1 AND bucket = $2 AND key = ANY($3::text[])',
          [profile.id, profile.bucket, confirmed],
        );
      });
      result.deleted.push(...confirmed);
    }
    for (const key of batch) {
      const error = failed.get(key);
      if (error) result.errors.push(error);
      else if (!deleted.has(key)) result.errors.push({ key, code: 'Unconfirmed', message: 'Deletion was not acknowledged' });
    }
  }
  return result;
}

/**
 * Walks a remote folder subtree (worker-side, paginated + capped) and upserts
 * every discovered directory and file into `objects_cache`, so the recursive
 * CTE can produce an exact roll-up.
 */
export async function harvestFolderStats(
  db: AppDB,
  profile: ConnectionRow,
  rootKey: string,
  maxEntries = 20000,
): Promise<{ truncated: boolean; entryCount: number }> {
  const sealed = await listingCredentials(db, profile);
  const stats = await vaultService.call('s3.folderStats', {
    profile: profileConfig(profile),
    credentials: { sealed },
    rootKey,
    maxEntries,
  });

  await db.transaction(async (tx) => {
    await verifyListingSnapshot(tx, { profile, sealed });
    // Directories first, then files: a key that is both keeps its directory row.
    // Each INSERT may name a key only once, so duplicates collapse (last wins).
    const dirKeys = [...new Set(stats.directories)];
    const dirSet = new Set(dirKeys);
    await insertHarvestRows(
      tx,
      dirKeys.map(key => ({ key, bytes: 128 + textBytes(key) * 2, params: [key, parentPrefixOf(key), lastSegment(key)] })),
      (rows) => `INSERT INTO objects_cache
           (profile_id, bucket, key, prefix, filename, is_dir, size, cached_at)
         VALUES ${rows}
         ON CONFLICT (profile_id, bucket, key) DO UPDATE
           SET prefix = EXCLUDED.prefix,
               filename = EXCLUDED.filename,
               cached_at = NOW()`,
      (start) => `($1, $2, $${start}, $${start + 1}, $${start + 2}, true, 0, NOW())`,
      [profile.id, profile.bucket],
    );

    const fileRows = new Map<string, HarvestRow>();
    for (const file of stats.files) {
      if (file.key === rootKey || dirSet.has(file.key)) {
        continue;
      }
      fileRows.set(file.key, {
        key: file.key,
        bytes: 128 + textBytes(file.key) * 2 + textBytes(file.eTag) + textBytes(file.lastModified) +
          textBytes(file.storageClass),
        params: [
          file.key,
          parentPrefixOf(file.key),
          lastSegment(file.key),
          file.size,
          file.eTag,
          file.lastModified,
          file.storageClass,
        ],
      });
    }
    await insertHarvestRows(
      tx,
      [...fileRows.values()],
      (rows) => `INSERT INTO objects_cache
           (profile_id, bucket, key, prefix, filename, is_dir, size, etag, last_modified, storage_class, cached_at)
         VALUES ${rows}
         ON CONFLICT (profile_id, bucket, key) DO UPDATE
           SET prefix = EXCLUDED.prefix,
               filename = EXCLUDED.filename,
               size = EXCLUDED.size,
               etag = EXCLUDED.etag,
               last_modified = EXCLUDED.last_modified,
               storage_class = EXCLUDED.storage_class,
               cached_at = NOW()`,
      (start) =>
        `($1, $2, $${start}, $${start + 1}, $${start + 2}, false, $${start + 3}, $${start + 4}, $${start + 5}, $${start + 6}, NOW())`,
      [profile.id, profile.bucket],
    );

    // A complete walk is the truth for this subtree: rows it did not see were
    // deleted elsewhere and must not count toward the "exact" size.
    if (!stats.truncated) {
      await tx.query(
        `DELETE FROM objects_cache
          WHERE profile_id = $1 AND bucket = $2 AND starts_with(key, $3) AND key <> $3
            AND NOT (key = ANY($4::text[]))`,
        [profile.id, profile.bucket, rootKey, [...stats.directories, ...stats.files.map(file => file.key)]],
      );
    }
  });

  return { truncated: stats.truncated, entryCount: stats.entryCount };
}

interface HarvestRow {
  key: string;
  /** Conservative byte estimate for the batch budget. */
  bytes: number;
  params: (string | number | null)[];
}

/**
 * Multi-row INSERT for `harvestFolderStats`, flushed at the same row and byte
 * limits as `upsertListingRows`. Each row carries its own parent prefix, so the
 * only shared parameters are the profile id and bucket (`$1`, `$2`).
 */
async function insertHarvestRows(
  tx: Pick<AppDB, 'query'>,
  rows: HarvestRow[],
  statement: (values: string) => string,
  rowValues: (firstParam: number) => string,
  sharedParams: string[],
): Promise<void> {
  const sharedBytes = sharedParams.reduce((total, value) => total + textBytes(value), 0);
  let params: (string | number | null)[] = [...sharedParams];
  let values: string[] = [];
  let batchBytes = sharedBytes;

  const flush = async () => {
    await tx.query(statement(values.join(', ')), params);
    params = [...sharedParams];
    values = [];
    batchBytes = sharedBytes;
  };

  for (const row of rows) {
    if (values.length > 0 && (values.length === MAX_BATCH_ROWS || batchBytes + row.bytes > MAX_BATCH_BYTES)) {
      await flush();
    }
    values.push(rowValues(params.length + 1));
    params.push(...row.params);
    batchBytes += row.bytes;
  }
  if (values.length > 0) await flush();
}

/** Parent folder prefix of a key, e.g. 'a/b/c.txt' → 'a/b/'. */
function parentPrefixOf(key: string): string {
  const slash = key.lastIndexOf('/');
  return slash === -1 ? '' : key.slice(0, slash + 1);
}
