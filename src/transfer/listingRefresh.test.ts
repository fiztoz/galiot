import { expect, test } from 'bun:test';
import { scheduleListingRefresh } from './listingRefresh';
import type { TransferEvent } from './protocol';

function setup(delay = 5) {
  let listener: ((event: TransferEvent) => void) | undefined;
  const refreshes: number[] = [];
  const keys: string[] = [];
  const stop = scheduleListingRefresh({
    subscribe(fn) { listener = fn; return () => { listener = undefined; }; },
  }, 'p', 'b', 'dir/', () => refreshes.push(1), delay, key => keys.push(key));
  const done = (upload: { profileId?: string; bucket?: string; key: string; prefix?: string }) =>
    listener?.({ type: 'done', taskId: 't', totalBytes: 1, upload: { profileId: 'p', bucket: 'b', ...upload } });
  return { done, keys, refreshes, stop };
}

test('the single-key callback receives the uploaded key and the full refresh is not used', async () => {
  const { done, keys, refreshes, stop } = setup();
  done({ key: 'dir/a.txt' });
  await Bun.sleep(15);
  expect(keys).toEqual(['dir/a.txt']);
  expect(refreshes).toEqual([]);
  stop();
});

test('events for other prefixes, buckets and profiles are ignored', async () => {
  const { done, keys, stop } = setup();
  done({ key: 'other/a.txt' });
  done({ key: 'dir/a.txt', bucket: 'other-bucket' });
  done({ key: 'dir/a.txt', profileId: 'other-profile' });
  await Bun.sleep(15);
  expect(keys).toEqual([]);
  stop();
});

test('several completions inside the delay produce one call per key', async () => {
  const { done, keys, stop } = setup();
  for (const key of ['dir/a', 'dir/b', 'dir/a', 'dir/c']) done({ key });
  await Bun.sleep(15);
  expect(keys).toEqual(['dir/a', 'dir/b', 'dir/c']);
  done({ key: 'dir/d' });
  stop();
  await Bun.sleep(15);
  expect(keys).toEqual(['dir/a', 'dir/b', 'dir/c']);
});

test('a folder upload into the viewed prefix reports its deeper keys', async () => {
  const { done, keys, stop } = setup();
  done({ key: 'dir/sub/deep.txt', prefix: 'dir/' });
  await Bun.sleep(15);
  expect(keys).toEqual(['dir/sub/deep.txt']);
  stop();
});
