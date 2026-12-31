import { expect } from "vitest";

const BUDGET_MS = 200;
const SAMPLES = 5;
/** Between linear growth over a 4x input (4) and quadratic growth (16). */
const MAX_RATIO = 8;
const QUARTER = 0.25;

/**
 * Fails when `run` is both over 200 ms on the full input and super-linear in its size. A loaded host
 * slows both sizes alike, so the ratio holds where a wall-clock limit alone does not. `build(k)`
 * makes the input at scale `k`, keeping the trailing characters that force backtracking.
 */
export function expectLinearTime(build: (k: number) => string, run: (input: string) => unknown): void {
  const time = (input: string): number => {
    const start = performance.now();
    run(input);
    return performance.now() - start;
  };
  const full = build(1);
  if (time(full) < BUDGET_MS) return;
  const quarter = build(QUARTER);
  let small = Infinity;
  let large = Infinity;
  // Interleaved, so a change in load hits both sizes; the minimum drops preempted samples.
  for (let i = 0; i < SAMPLES; i++) {
    small = Math.min(small, time(quarter));
    large = Math.min(large, time(full));
  }
  if (large < BUDGET_MS) return;
  expect(large / small, `${large.toFixed(0)} ms for the full input, ${small.toFixed(0)} ms for a quarter of it`).toBeLessThan(MAX_RATIO);
}
