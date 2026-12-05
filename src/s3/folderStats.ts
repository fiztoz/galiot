import type { FolderStatsResult } from '../vault/protocol';
import type { RemoteS3 } from './remote';

/**
 * Consecutive truncated pages with no keys and no prefixes tolerated before the
 * walk gives up. A few empty pages happen while a gateway scans delete markers;
 * an unbounded run means a gateway that never makes progress.
 */
export const MAX_EMPTY_TRUNCATED_PAGES = 3;

/**
 * Walks a folder subtree depth-first with delimiter listing, collecting every
 * directory and file entry for an exact roll-up (roadmap 2.4). Capped so a
 * single click can never run away on a huge bucket. A walk that stops early for
 * any reason (entry cap, repeated token, empty pages, missing token) reports
 * `truncated: true`, so the caller treats the result as a lower bound.
 */
export async function collectFolderStats(
  client: Pick<RemoteS3, 'listObjects'>,
  rootKey: string,
  maxEntries: number,
): Promise<FolderStatsResult> {
  const directories: string[] = [];
  const files: FolderStatsResult['files'] = [];
  const stack: string[] = [rootKey];

  let entryCount = 0;
  let truncated = false;

  while (stack.length > 0 && !truncated) {
    const prefix = stack.pop() as string;
    let continuationToken: string | undefined;
    const seenTokens = new Set<string>();
    let emptyTruncatedPages = 0;

    do {
      const page = await client.listObjects(prefix, {
        delimiter: '/',
        maxKeys: 1000,
        continuationToken,
      });

      for (const childPrefix of page.prefixes) {
        entryCount += 1;
        if (entryCount > maxEntries) {
          truncated = true;
          break;
        }
        directories.push(childPrefix);
        stack.push(childPrefix);
      }

      for (const object of page.objects) {
        entryCount += 1;
        if (entryCount > maxEntries) {
          truncated = true;
          break;
        }
        files.push({
          key: object.key,
          size: object.size,
          lastModified: object.lastModified,
          eTag: object.eTag,
          storageClass: object.storageClass,
        });
      }

      continuationToken = page.isTruncated ? page.nextContinuationToken : undefined;
      if (page.isTruncated) {
        // A truncated page without a token means the rest was never walked.
        if (!continuationToken) truncated = true;
        else if (seenTokens.has(continuationToken)) truncated = true;
        else seenTokens.add(continuationToken);

        if (page.objects.length === 0 && page.prefixes.length === 0) {
          emptyTruncatedPages += 1;
          if (emptyTruncatedPages >= MAX_EMPTY_TRUNCATED_PAGES) truncated = true;
        } else {
          emptyTruncatedPages = 0;
        }
      }
    } while (continuationToken && !truncated);
  }

  return { directories, files, truncated, entryCount };
}
