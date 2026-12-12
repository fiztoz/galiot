import { describe, expect, test } from 'bun:test';
import { mapLimit } from './mapLimit';

const tick = () => new Promise<void>(resolve => setTimeout(resolve, 1));

describe('mapLimit', () => {
  test('keeps result order whatever order the calls finish in', async () => {
    const result = await mapLimit([30, 1, 20, 2, 10], 3, async (delay, index) => {
      await new Promise(resolve => setTimeout(resolve, delay));
      return `${index}:${delay}`;
    });
    expect(result).toEqual(['0:30', '1:1', '2:20', '3:2', '4:10']);
  });

  test('never runs more than the limit at once, and uses all of it', async () => {
    let inFlight = 0;
    let peak = 0;
    const result = await mapLimit(Array.from({ length: 20 }, (_, i) => i), 4, async item => {
      peak = Math.max(peak, ++inFlight);
      await tick();
      inFlight--;
      return item * 2;
    });
    expect(peak).toBe(4);
    expect(result).toEqual(Array.from({ length: 20 }, (_, i) => i * 2));
  });

  test('handles an empty list and a limit larger than the list', async () => {
    expect(await mapLimit([], 4, async () => 1)).toEqual([]);
    expect(await mapLimit([1, 2], 10, async item => item + 1)).toEqual([2, 3]);
  });

  test('the first error stops new starts, waits for running calls and is the one thrown', async () => {
    const started: number[] = [];
    const finished: number[] = [];
    let markThreeStarted!: () => void;
    const threeStarted = new Promise<void>(resolve => { markThreeStarted = resolve; });
    const run = mapLimit(Array.from({ length: 10 }, (_, i) => i), 2, async item => {
      started.push(item);
      // Item 2 fails only once item 3 is running, so the failure always lands
      // while a call is in flight, however the runner schedules timers.
      if (item === 2) {
        await threeStarted;
        throw new Error('first failure');
      }
      if (item === 3) {
        markThreeStarted();
        await tick();
      }
      finished.push(item);
      if (item === 3) throw new Error('later failure');
      return item;
    });
    await expect(run).rejects.toThrow('first failure');
    // Item 3 was already running when item 2 failed: it settled before the throw.
    expect(finished).toContain(3);
    expect(started.every(item => item <= 3)).toBe(true);
    expect(started).not.toContain(4);
  });

  test('an aborted signal stops new starts and throws its reason', async () => {
    const controller = new AbortController();
    const started: number[] = [];
    const run = mapLimit(Array.from({ length: 10 }, (_, i) => i), 2, async item => {
      started.push(item);
      if (item === 1) controller.abort(new Error('stopped'));
      await tick();
      return item;
    }, controller.signal);
    await expect(run).rejects.toThrow('stopped');
    expect(started.length).toBeLessThanOrEqual(3);
    expect(started).not.toContain(9);
  });

  test('a signal that is already aborted starts nothing', async () => {
    const started: number[] = [];
    const run = mapLimit([1, 2, 3], 2, async item => { started.push(item); return item; }, AbortSignal.abort(new Error('early')));
    await expect(run).rejects.toThrow('early');
    expect(started).toEqual([]);
  });
});
