import { mapLimit } from '../lib/mapLimit.ts';
import { S3RequestError, type ObjectMeta, type PartInfo } from '../s3/client.ts';
import { isStrongETag } from '../s3/clientHeaders.ts';
import type { client } from './apiContext.ts';
import { BadRequestError } from './requestBody.ts';

/** AWS CopyObject limit; above it the copy must go through UploadPartCopy. */
export const COPY_SINGLE_LIMIT = 5 * 1024 ** 3;
const COPY_PART_SIZE = 512 * 1024 ** 2;
/** Concurrent UploadPartCopy calls for one object. */
const COPY_PART_CONCURRENCY = 4;
/** Concurrent destination existence checks before a folder copy writes anything. */
const TREE_PREFLIGHT_CONCURRENCY = 8;
/** Concurrent objects copied by one folder copy. */
const TREE_COPY_CONCURRENCY = 4;
const MAX_TREE_ENTRIES = 10_000;
/** Budget for removing one interrupted multipart upload after its copy stopped. */
const MULTIPART_ABORT_TIMEOUT_MS = 10_000;

/** Every object under a prefix, capped so one walk cannot run away on a huge bucket. */
export async function listTreeObjects(
  s3: ReturnType<typeof client>,
  prefix: string,
): Promise<{ key: string; size: number; storageClass: string | null }[]> {
  const objects: { key: string; size: number; storageClass: string | null }[] = [];
  const seenTokens = new Set<string>();
  let continuationToken: string | undefined;
  do {
    const page = await s3.listObjects(prefix, { maxKeys: 1000, continuationToken });
    for (const object of page.objects) {
      objects.push({ key: object.key, size: object.size, storageClass: object.storageClass });
      if (objects.length > MAX_TREE_ENTRIES) {
        throw new BadRequestError(`This folder has more than ${MAX_TREE_ENTRIES} objects. Work on it in smaller parts.`);
      }
    }
    continuationToken = page.isTruncated ? page.nextContinuationToken : undefined;
    if (page.isTruncated) {
      if (!continuationToken || seenTokens.has(continuationToken) || seenTokens.size >= MAX_TREE_ENTRIES) {
        throw new BadRequestError('The provider did not return a complete folder listing.');
      }
      seenTokens.add(continuationToken);
    }
  } while (continuationToken);
  return objects;
}

/** One object, copied inside S3. Large objects use multipart copy, never the browser. */
async function copyOne(
  s3: ReturnType<typeof client>,
  cleanup: ReturnType<typeof client>,
  sourceKey: string,
  destKey: string,
  moving: boolean,
) {
  const meta = await s3.headObject(sourceKey);
  const eTag = isStrongETag(meta.eTag) ? meta.eTag : undefined;
  const versionId = meta.versionId || undefined;
  const source = { key: sourceKey, eTag: meta.eTag, versioned: meta.versionId !== null };
  const immutableVersion = versionId !== undefined && versionId !== 'null';
  if (!Number.isSafeInteger(meta.contentLength) || meta.contentLength < 0 || meta.contentLength > 10000 * COPY_SINGLE_LIMIT) {
    throw new BadRequestError('Invalid object size for S3 copy.');
  }
  const multipart = meta.contentLength > COPY_SINGLE_LIMIT;
  const destinationCondition = multipart ? 'multipart-create' : 'copy-create';
  if (!s3.supportsCondition(destinationCondition)) {
    throw new BadRequestError(`Overwrite protection (${destinationCondition}) has not been verified for this bucket.`);
  }
  if (!eTag && (moving || (multipart && !immutableVersion))) {
    throw new BadRequestError(`Cannot safely copy ${sourceKey}: the provider did not return a strong ETag.`);
  }
  if (!multipart) {
    await s3.copyObject(sourceKey, destKey, versionId, eTag, '*');
    return source;
  }
  if (!immutableVersion && !s3.supportsCondition('copy')) {
    throw new BadRequestError('A multipart copy requires a pinned version or verified copy-source preconditions.');
  }
  await multipartCopy(s3, cleanup, { key: sourceKey, versionId, eTag }, destKey, meta, '*');
  return source;
}

/** Headers a CopyObject would keep but UploadPartCopy drops. Storage class is not carried, as for a single copy. */
function copiedContentHeaders(meta: ObjectMeta): Record<string, string> {
  const headers: Record<string, string> = { ...meta.metadata };
  if (meta.cacheControl) headers['cache-control'] = meta.cacheControl;
  if (meta.contentDisposition) headers['content-disposition'] = meta.contentDisposition;
  if (meta.contentEncoding) headers['content-encoding'] = meta.contentEncoding;
  if (meta.contentLanguage) headers['content-language'] = meta.contentLanguage;
  if (meta.expires) headers.expires = meta.expires;
  return headers;
}

/** UploadPartCopy over the whole source, finished or aborted as one unit. */
export async function multipartCopy(
  s3: ReturnType<typeof client>,
  cleanup: ReturnType<typeof client>,
  source: { key: string; versionId?: string; eTag?: string },
  destKey: string,
  meta: ObjectMeta,
  ifNoneMatch?: '*',
): Promise<void> {
  const uploadId = await s3.createMultipartUpload(destKey, meta.contentType, copiedContentHeaders(meta));
  const parts: PartInfo[] = [];
  try {
    const partSize = Math.max(COPY_PART_SIZE, Math.ceil(meta.contentLength / 10000));
    const ranges: { partNumber: number; start: number; end: number }[] = [];
    for (let start = 0; start < meta.contentLength; start += partSize) {
      ranges.push({ partNumber: ranges.length + 1, start, end: Math.min(start + partSize, meta.contentLength) - 1 });
    }
    await mapLimit(ranges, COPY_PART_CONCURRENCY, async ({ partNumber, start, end }) => {
      const partTag = await s3.copyPart(source.key, destKey, uploadId, partNumber, start, end, source.eTag, source.versionId);
      parts.push({ PartNumber: partNumber, ETag: partTag });
    });
    // Parts finish in any order; S3 requires the completion list in part order.
    parts.sort((a, b) => a.PartNumber - b.PartNumber);
    await s3.completeMultipartUpload(destKey, uploadId, parts, ifNoneMatch);
  } catch (error) {
    // Best effort, on a client that an aborted request or closed session cannot
    // cancel, so a stopped copy does not leave billable parts in the bucket.
    await cleanup.send(cleanup.objectUrl(destKey, { uploadId }), {
      method: 'DELETE',
      signal: AbortSignal.timeout(MULTIPART_ABORT_TIMEOUT_MS),
    }).then(res => res.body?.cancel()).catch(() => {});
    throw error;
  }
}

export async function copyTree(
  s3: ReturnType<typeof client>,
  cleanup: ReturnType<typeof client>,
  sourceKey: string,
  destKey: string,
  moving = false,
): Promise<{ key: string; eTag: string; versioned: boolean }[]> {
  const folder = sourceKey.endsWith('/');
  if (!destKey) throw new BadRequestError('destKey is required.');
  if (folder && !destKey.endsWith('/')) throw new BadRequestError('A folder destination must end with /.');
  if (sourceKey === destKey || (folder && destKey.startsWith(sourceKey))) {
    throw new BadRequestError('Source and destination overlap.');
  }
  if (moving && !s3.supportsCondition('move')) {
    throw new BadRequestError('Conditional moves have not been verified for this bucket. Use Copy to retain the source.');
  }
  const keys = folder ? (await listTreeObjects(s3, sourceKey)).map(row => row.key) : [sourceKey];
  const sources = new Set(keys);
  const mapping = keys.map(key => {
    if (!key.startsWith(sourceKey)) throw new BadRequestError('The provider listed a key outside the source prefix.');
    const destination = destKey + key.slice(sourceKey.length);
    if (sources.has(destination)) throw new BadRequestError('Source and destination object keys overlap.');
    // Validate every request path before the first mutation.
    s3.objectUrl(key);
    s3.objectUrl(destination);
    return { key, destination };
  });
  // Catch existing collisions across the folder before creating any copies.
  // The condition on each final write also covers changes after these reads.
  // The first existing destination stops the checks that have not started.
  if (folder) {
    await mapLimit(mapping, TREE_PREFLIGHT_CONCURRENCY, async ({ destination }) => {
      try {
        await s3.headObject(destination);
      } catch (error) {
        if (error instanceof S3RequestError && error.status === 404) return;
        throw error;
      }
      throw new S3RequestError('CopyObject', 409, 'DestinationExists', `"${destination}" already exists. Choose a different destination.`);
    });
  }
  const copied: Awaited<ReturnType<typeof copyOne>>[] = [];
  let failedDestination: string | undefined;
  try {
    await mapLimit(mapping, TREE_COPY_CONCURRENCY, async ({ key, destination }) => {
      try {
        copied.push(await copyOne(s3, cleanup, key, destination, moving));
      } catch (error) {
        failedDestination ??= destination;
        throw error;
      }
    });
  } catch (error) {
    // Copies in flight when the first failure arrived have settled by now, so the count is final.
    if (error instanceof S3RequestError && (error.status === 409 || error.status === 412 ||
        error.code === 'PreconditionFailed' || error.code === 'ConditionalRequestConflict')) {
      throw new S3RequestError(error.operation, 409, error.code,
        `Copy to "${failedDestination}" stopped because the destination exists or a revision changed. ` +
        `Copied ${copied.length} of ${mapping.length}. All sources were retained. Refresh and choose an unused destination.`);
    }
    throw error;
  }
  return copied;
}
