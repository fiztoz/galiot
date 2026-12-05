import { describe, expect, test } from 'bun:test';
import { MAX_EMPTY_TRUNCATED_PAGES, collectFolderStats } from './folderStats';
import type { ListObjectsResult } from './client';

type Page = Partial<ListObjectsResult>;

function file(key: string, size = 1): ListObjectsResult['objects'][number] {
  return { key, size, lastModified: '2026-06-11T00:00:00.000Z', eTag: '"e"', storageClass: 'STANDARD' } as never;
}

function stub(respond: (prefix: string, token: string | undefined) => Page) {
  const calls: { prefix: string; token: string | undefined }[] = [];
  const client = {
    listObjects: async (prefix: string | undefined, options?: { continuationToken?: string }) => {
      calls.push({ prefix: prefix ?? '', token: options?.continuationToken });
      return { objects: [], prefixes: [], isTruncated: false, ...respond(prefix ?? '', options?.continuationToken) };
    },
  };
  return { client: client as never, calls };
}

describe('collectFolderStats', () => {
  test('a repeated token with empty truncated pages stops with truncated: true', async () => {
    const { client, calls } = stub(() => ({ isTruncated: true, nextContinuationToken: 'same' }));
    const result = await collectFolderStats(client, 'root/', 20_000);
    expect(result.truncated).toBe(true);
    expect(calls.length).toBeLessThanOrEqual(MAX_EMPTY_TRUNCATED_PAGES + 1);
  });

  test('distinct tokens with empty truncated pages stop after the empty-page cap', async () => {
    let n = 0;
    const { client, calls } = stub(() => ({ isTruncated: true, nextContinuationToken: `t${n++}` }));
    const result = await collectFolderStats(client, 'root/', 20_000);
    expect(result.truncated).toBe(true);
    expect(calls).toHaveLength(MAX_EMPTY_TRUNCATED_PAGES);
  });

  test('a truncated page with no token is incomplete', async () => {
    const { client } = stub(() => ({ objects: [file('root/a.txt')], isTruncated: true }));
    const result = await collectFolderStats(client, 'root/', 20_000);
    expect(result.truncated).toBe(true);
    expect(result.files.map(f => f.key)).toEqual(['root/a.txt']);
  });

  test('a normal two-page walk with nested prefixes is complete', async () => {
    const { client } = stub((prefix, token) => {
      if (prefix === 'root/' && token === undefined) {
        return { prefixes: ['root/a/'], objects: [file('root/1.txt')], isTruncated: true, nextContinuationToken: 'p2' };
      }
      if (prefix === 'root/' && token === 'p2') {
        return { prefixes: ['root/b/'], objects: [file('root/2.txt')] };
      }
      if (prefix === 'root/a/') return { prefixes: ['root/a/c/'], objects: [file('root/a/3.txt')] };
      if (prefix === 'root/a/c/') return { objects: [file('root/a/c/4.txt')] };
      return {};
    });
    const result = await collectFolderStats(client, 'root/', 20_000);
    expect(result.truncated).toBe(false);
    expect([...result.directories].sort()).toEqual(['root/a/', 'root/a/c/', 'root/b/']);
    expect(result.files.map(f => f.key).sort()).toEqual([
      'root/1.txt', 'root/2.txt', 'root/a/3.txt', 'root/a/c/4.txt',
    ]);
    expect(result.entryCount).toBe(7);
  });

  test('the maxEntries cap still sets truncated', async () => {
    const { client } = stub(() => ({
      objects: [file('root/1'), file('root/2'), file('root/3')],
      isTruncated: true,
      nextContinuationToken: 'more',
    }));
    const result = await collectFolderStats(client, 'root/', 2);
    expect(result.truncated).toBe(true);
    expect(result.files).toHaveLength(2);
  });
});
