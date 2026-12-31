/**
 * A bounded pool over Promise workers, for a module a CLI loads at start-up: it reaches no `effect`.
 */

import { type PoolConcurrencyOptions, resolveConcurrency } from "./limits.js";

/**
 * Runs `worker` over `items`, at most `concurrency` at a time, and answers in input order.
 *
 * The first worker to fail rejects the pool with its own error, and no further item starts. Workers
 * already running are not stopped, and what they answer is dropped. `concurrency` resolves as it does
 * for `forEachBounded`: the option, then the env var, then the default, up to `maxConcurrency` (64).
 */
export async function runPool<T, A>(
  items: Iterable<T>,
  worker: (item: T, index: number) => Promise<A>,
  options: PoolConcurrencyOptions = {},
): Promise<Array<A>> {
  const list = Array.from(items);
  const pending = list.entries();
  const answers: Array<A> = [];
  let failed = false;

  const lane = async (): Promise<void> => {
    while (!failed) {
      const next = pending.next();
      if (next.done) return;
      const [index, item] = next.value;
      try {
        answers[index] = await worker(item, index);
      } catch (error) {
        failed = true;
        throw error;
      }
    }
  };

  const lanes = Math.min(resolveConcurrency(options), list.length);
  await Promise.all(Array.from({ length: lanes }, lane));
  return answers;
}
