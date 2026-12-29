import { describeDstFault, makeDstPlan } from "./plan.js";
import { DST_MAX_SEED } from "./prng.js";
import { defaultDstReproCommand, readPinnedDstSeed } from "./seed.js";
import { shrinkDstPlan } from "./shrink.js";
import { simulateDst } from "./simulate.js";
import type { DstMessage, DstPlan, DstRun, DstSuite, DstTraceEvent } from "./types.js";

const DEFAULT_SEED_COUNT = 250;

export interface DstSeedRange {
  readonly start: number;
  readonly count: number;
}

export interface DstRunOptions {
  /** Default: 250 seeds from 1. A pinned seed (`--dst-seed`, `DST_SEED`) replaces it. */
  readonly seeds?: DstSeedRange | undefined;
  /** Seeds that failed before. They run first, and are skipped when a seed is pinned. */
  readonly regressionSeeds?: ReadonlyArray<number> | undefined;
  /** The command a counterexample prints. It must set `DST_SEED` or pass `--dst-seed` to the test process. */
  readonly reproCommand?: ((seed: number) => string) | undefined;
}

/** The smallest failing run found from `seed`. The same seed always gives the same one. */
export interface DstCounterexample<M extends DstMessage> {
  readonly seed: number;
  readonly invariantViolated: string;
  readonly detail: string;
  readonly minimalSteps: ReadonlyArray<{
    readonly step: number;
    readonly actor: string;
    readonly op: string;
    readonly fault?: string;
  }>;
  readonly reproCommand: string;
  /** The minimal plan, for `replayDstPlan`. */
  readonly plan: DstPlan<M>;
  /** What happened when the minimal plan ran. */
  readonly trace: ReadonlyArray<DstTraceEvent>;
}

export interface DstReport<M extends DstMessage> {
  readonly suite: string;
  readonly status: "pass" | "fail";
  /** Seeds of `seedRange` that ran, the failing one included. */
  readonly seedsRun: number;
  readonly seedRange: DstSeedRange;
  readonly regressionSeedsPassed: ReadonlyArray<number>;
  /** Wall-clock time: the only field that differs between two runs. */
  readonly durationMs: number;
  readonly shrunkCounterexample?: DstCounterexample<M>;
}

type Engine<A> = Generator<PromiseLike<unknown>, A, unknown>;

function driveSync<A>(engine: Engine<A>): A {
  const result = engine.next();
  if (result.done !== true) throw new Error("A DST handler yielded a promise: use runDstAsync or replayDstPlanAsync");
  return result.value;
}

async function driveAsync<A>(engine: Engine<A>): Promise<A> {
  let result = engine.next();
  while (result.done !== true) {
    let settled: { readonly value: unknown } | { readonly error: unknown };
    try {
      settled = { value: await result.value };
    } catch (error) {
      settled = { error };
    }
    result = "value" in settled ? engine.next(settled.value) : engine.throw(settled.error);
  }
  return result.value;
}

function* counterexample<M extends DstMessage, Memory, Reply>(
  suite: DstSuite<M, Memory, Reply>,
  seed: number,
  first: DstRun,
  reproCommand: (seed: number) => string,
): Engine<DstCounterexample<M>> {
  const plan = makeDstPlan(suite, seed);
  let run = yield* simulateDst(suite, plan);
  if (JSON.stringify(run) !== JSON.stringify(first) || run.violation === undefined) {
    throw new Error(
      `DST suite "${suite.name}" is not deterministic: seed ${seed} ran differently the second time. ` +
        "Take time from context.now() and randomness from the random it is given.",
    );
  }
  const { invariant } = run.violation;
  const minimal = yield* shrinkDstPlan(plan, function* (candidate) {
    const attempt = yield* simulateDst(suite, candidate);
    if (attempt.violation?.invariant !== invariant) return false;
    run = attempt;
    return true;
  });
  return {
    seed,
    invariantViolated: invariant,
    detail: run.violation?.detail ?? "",
    minimalSteps: minimal.steps.map(({ step, actor, message, fault }) => ({
      step,
      actor,
      op: message.op,
      ...(fault === undefined ? {} : { fault: describeDstFault(fault) }),
    })),
    reproCommand: reproCommand(seed),
    plan: minimal,
    trace: run.trace,
  };
}

function assertSeedRange({ start, count }: DstSeedRange): void {
  const last = start + count - 1;
  if (!Number.isInteger(start) || !Number.isInteger(count) || start < 0 || count < 1 || last > DST_MAX_SEED) {
    throw new Error(`DST seeds need start >= 0, count >= 1 and a last seed up to ${DST_MAX_SEED}, got ${start} + ${count}`);
  }
}

function* explore<M extends DstMessage, Memory, Reply>(
  suite: DstSuite<M, Memory, Reply>,
  options: DstRunOptions | undefined,
): Engine<DstReport<M>> {
  const startedAt = performance.now();
  const pinned = readPinnedDstSeed();
  const seedRange = pinned === undefined ? (options?.seeds ?? { start: 1, count: DEFAULT_SEED_COUNT }) : { start: pinned, count: 1 };
  const regressionSeeds = pinned === undefined ? (options?.regressionSeeds ?? []) : [];
  for (const range of [seedRange, ...regressionSeeds.map((start) => ({ start, count: 1 }))]) assertSeedRange(range);

  const regressionSeedsPassed: Array<number> = [];
  let seedsRun = 0;
  const report = (shrunkCounterexample?: DstCounterexample<M>): DstReport<M> => ({
    suite: suite.name,
    status: shrunkCounterexample === undefined ? "pass" : "fail",
    seedsRun,
    seedRange,
    regressionSeedsPassed,
    durationMs: performance.now() - startedAt,
    ...(shrunkCounterexample === undefined ? {} : { shrunkCounterexample }),
  });
  for (let index = 0; index < regressionSeeds.length + seedRange.count; index += 1) {
    const regression = regressionSeeds[index];
    const seed = regression ?? seedRange.start + index - regressionSeeds.length;
    if (regression === undefined) seedsRun += 1;
    const run = yield* simulateDst(suite, makeDstPlan(suite, seed));
    if (run.violation !== undefined) {
      return report(yield* counterexample(suite, seed, run, options?.reproCommand ?? defaultDstReproCommand));
    }
    if (regression !== undefined) regressionSeedsPassed.push(regression);
  }
  return report();
}

/** Runs a suite over its seeds and stops at the first failure, shrunk. For handlers that yield no promise. */
export function runDst<M extends DstMessage, Memory, Reply>(
  suite: DstSuite<M, Memory, Reply>,
  options?: DstRunOptions,
): DstReport<M> {
  return driveSync(explore(suite, options));
}

/** `runDst` for handlers that wait on promises. One handler runs at a time, so the order stays the seed's. */
export function runDstAsync<M extends DstMessage, Memory, Reply>(
  suite: DstSuite<M, Memory, Reply>,
  options?: DstRunOptions,
): Promise<DstReport<M>> {
  return driveAsync(explore(suite, options));
}

/** Runs one plan, such as a counterexample's, and answers its trace. */
export function replayDstPlan<M extends DstMessage, Memory, Reply>(
  suite: DstSuite<M, Memory, Reply>,
  plan: DstPlan<M>,
): DstRun {
  return driveSync(simulateDst(suite, plan));
}

/** `replayDstPlan` for handlers that wait on promises. */
export function replayDstPlanAsync<M extends DstMessage, Memory, Reply>(
  suite: DstSuite<M, Memory, Reply>,
  plan: DstPlan<M>,
): Promise<DstRun> {
  return driveAsync(simulateDst(suite, plan));
}

/** Waits for a promise inside a handler: `const row = yield* dstAwait(load())`. */
export function* dstAwait<A>(promise: PromiseLike<A>): Generator<PromiseLike<A>, A, unknown> {
  return (yield promise) as A;
}

/** Throws the counterexample of a failed report, with its steps and its repro command. */
export function assertDstPassed<M extends DstMessage>(report: DstReport<M>): void {
  const found = report.shrunkCounterexample;
  if (found === undefined) return;
  const steps = found.minimalSteps.map(
    ({ step, actor, op, fault }) => `  #${step} ${actor} ${op}${fault === undefined ? "" : ` [${fault}]`}`,
  );
  throw new Error(
    [`${report.suite}: ${found.invariantViolated} (seed ${found.seed}): ${found.detail}`, ...steps, `Repro: ${found.reproCommand}`].join("\n"),
  );
}
