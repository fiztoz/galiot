import type { ListObjectsResult } from '../s3/client';
import type { AppDB } from './client';

type Listing = Pick<ListObjectsResult, 'objects' | 'prefixes'>;
type ListingObject = Listing['objects'][number];

// Seven per-row parameters plus three shared parameters. The byte budget also
// keeps long keys and repeated path segments from inflating a worker RPC.
export const MAX_BATCH_ROWS = 256;
export const MAX_BATCH_BYTES = 512 * 1024;

export function textBytes(value: string | null): number {
  // Conservative UTF-8 upper bound, without allocating an encoded copy.
  return (value?.length ?? 0) * 3;
}

function filenameOf(key: string): string {
  const trimmed = key.endsWith('/') ? key.slice(0, -1) : key;
  return trimmed.slice(trimmed.lastIndexOf('/') + 1);
}

/**
 * Append listing rows using the caller's transaction; never delete rows or
 * commit. Last object wins for duplicate keys, but a directory wins over an
 * object in the same listing prefix, even across separate append calls.
 */
export async function upsertListingRows(
  tx: Pick<AppDB, 'query'>,
  profileId: string,
  bucket: string,
  prefix: string,
  listing: Listing,
  signal?: AbortSignal,
): Promise<void> {
  signal?.throwIfAborted();
  const rows = new Map<string, ListingObject | null>();
  for (const dir of listing.prefixes) rows.set(dir, null);
  for (const obj of listing.objects) {
    if ((prefix !== '' && obj.key === prefix) || rows.get(obj.key) === null) continue;
    rows.set(obj.key, obj);
  }

  const sharedParams = [profileId, bucket, prefix];
  const sharedBytes = sharedParams.reduce((total, value) => total + textBytes(value), 0);
  let params: (string | boolean | number | null)[] = [...sharedParams];
  let values: string[] = [];
  let batchBytes = sharedBytes;

  const flush = async () => {
    signal?.throwIfAborted();
    await tx.query(
      `INSERT INTO objects_cache AS cached
         (profile_id, bucket, key, prefix, filename, is_dir, size, etag, last_modified, storage_class, content_type, cached_at)
       VALUES ${values.join(', ')}
       ON CONFLICT (profile_id, bucket, key) DO UPDATE
         SET prefix = EXCLUDED.prefix,
             filename = EXCLUDED.filename,
             is_dir = EXCLUDED.is_dir,
             size = EXCLUDED.size,
             etag = CASE WHEN EXCLUDED.is_dir THEN cached.etag ELSE EXCLUDED.etag END,
             last_modified = CASE WHEN EXCLUDED.is_dir THEN cached.last_modified ELSE EXCLUDED.last_modified END,
             storage_class = CASE WHEN EXCLUDED.is_dir THEN cached.storage_class ELSE EXCLUDED.storage_class END,
             content_type = CASE WHEN EXCLUDED.is_dir THEN cached.content_type ELSE EXCLUDED.content_type END,
             cached_at = EXCLUDED.cached_at
       WHERE EXCLUDED.is_dir OR NOT cached.is_dir OR cached.prefix <> EXCLUDED.prefix`,
      params,
    );
    signal?.throwIfAborted();
    params = [...sharedParams];
    values = [];
    batchBytes = sharedBytes;
  };

  for (const [key, obj] of rows) {
    const filename = filenameOf(key);
    const rowBytes = 128 + textBytes(key) + textBytes(filename) +
      textBytes(obj?.eTag ?? null) + textBytes(obj?.lastModified ?? null) + textBytes(obj?.storageClass ?? null);
    if (values.length > 0 && (values.length === MAX_BATCH_ROWS || batchBytes + rowBytes > MAX_BATCH_BYTES)) {
      await flush();
    }
    const start = params.length + 1;
    values.push(`($1, $2, $${start}, $3, $${start + 1}, $${start + 2}, $${start + 3}, $${start + 4}, $${start + 5}, $${start + 6}, NULL, NOW())`);
    params.push(key, filename, obj === null, obj === null ? 0 : obj.size, obj?.eTag ?? null,
      obj?.lastModified ?? null, obj?.storageClass ?? null);
    batchBytes += rowBytes;
  }
  if (values.length > 0) await flush();
}
