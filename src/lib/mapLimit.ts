/**
 * Maps `items` through `fn` with at most `limit` calls in flight, keeping result order.
 *
 * On the first rejection, or once `signal` aborts, no further item is started.
 * Calls already running are awaited, so nothing is left running behind the
 * caller, and then the first error (or the abort reason) is thrown.
 */
export async function mapLimit<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T, index: number) => Promise<R>,
  signal?: AbortSignal,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  const width = Math.max(1, Math.min(Math.floor(limit) || 1, items.length));
  let next = 0;
  let failed = false;
  let failure: unknown;

  async function worker(): Promise<void> {
    while (!failed && next < items.length) {
      if (signal?.aborted) {
        failed = true;
        failure = signal.reason;
        return;
      }
      const index = next++;
      try {
        results[index] = await fn(items[index] as T, index);
      } catch (error) {
        if (!failed) {
          failed = true;
          failure = error;
        }
        return;
      }
    }
  }

  await Promise.all(Array.from({ length: width }, worker));
  if (failed) throw failure;
  return results;
}
