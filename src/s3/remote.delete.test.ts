import { afterEach, expect, spyOn, test } from 'bun:test';
import { RemoteS3 } from './remote';

const fetchFixture = () => spyOn(globalThis, 'fetch');
let transport: ReturnType<typeof fetchFixture> | undefined;
afterEach(() => transport?.mockRestore());

const remote = () => new RemoteS3('s', undefined, async () => 's');
const keyList = (count: number) => Array.from({ length: count }, (_, i) => `k${String(i).padStart(4, '0')}`);

/** Answers each delete batch by its first key; `fail` names the batches (by first key) that error. */
function deleteBackend(fail: Set<string>, slowMs: number) {
  const batches: string[][] = [];
  let running = 0;
  let peak = 0;
  const forward = async (_input: RequestInfo | URL, init?: RequestInit) => {
    const { keys } = JSON.parse(String(init?.body)) as { keys: string[] };
    batches.push(keys);
    if (fail.has(keys[0]!)) return Response.json({ ok: false, error: 'upstream refused' }, { status: 500 });
    peak = Math.max(peak, ++running);
    await new Promise(resolve => setTimeout(resolve, slowMs));
    running--;
    return Response.json({ ok: true, result: { deleted: keys, errors: [] } });
  };
  transport = fetchFixture().mockImplementation(Object.assign(forward, { preconnect: fetch.preconnect }));
  return { batches, peak: () => peak };
}

test('a failed batch marks only its own keys, and the other batches keep their results', async () => {
  const keys = keyList(128 * 2 + 10);
  const { batches } = deleteBackend(new Set([keys[128]!]), 5);
  const result = await remote().deleteObjects(keys);

  expect(batches).toHaveLength(3);
  expect(result.deleted).toEqual([...keys.slice(0, 128), ...keys.slice(256)]);
  expect(result.errors.map(e => e.key)).toEqual(keys.slice(128, 256));
  expect(result.errors.every(e => e.code === 'UnconfirmedDelete')).toBe(true);
  // Every key is accounted for exactly once.
  expect(result.deleted.length + result.errors.length).toBe(keys.length);
});

test('batches never started after the first failure are unconfirmed, and at most four run at once', async () => {
  const keys = keyList(128 * 6);
  const { batches, peak } = deleteBackend(new Set([keys[0]!]), 40);
  const result = await remote().deleteObjects(keys);

  expect(batches).toHaveLength(4);
  expect(peak()).toBe(3);
  expect(result.deleted).toEqual(keys.slice(128, 128 * 4));
  expect(result.errors.map(e => e.key)).toEqual([...keys.slice(0, 128), ...keys.slice(128 * 4)]);
  expect(result.errors.every(e => e.code === 'UnconfirmedDelete')).toBe(true);
});

test('an empty list sends nothing', async () => {
  const { batches } = deleteBackend(new Set(), 0);
  expect(await remote().deleteObjects([])).toEqual({ deleted: [], errors: [] });
  expect(batches).toHaveLength(0);
});

test('batches stay at 128 keys and run four at a time', async () => {
  const keys = keyList(128 * 8);
  const { batches, peak } = deleteBackend(new Set(), 5);
  const result = await remote().deleteObjects(keys);
  expect(batches.every(batch => batch.length === 128)).toBe(true);
  expect(peak()).toBe(4);
  expect(result.deleted).toEqual(keys);
  expect(result.errors).toEqual([]);
});
