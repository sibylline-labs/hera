import { describeDstFault, makeDstPlan } from "./plan.js";
import type { DstCounterexample } from "./run.js";
import { shrinkDstChoices, shrinkDstPlan } from "./shrink.js";
import { simulateDst } from "./simulate.js";
import type { DstMessage, DstPlan, DstRun, DstSuite } from "./types.js";

/** The smallest run found that trips the invariant `first` tripped: fewer steps and faults, then smaller draws. */
export function* dstCounterexample<M extends DstMessage, Memory, Reply>(
  suite: DstSuite<M, Memory, Reply>,
  seed: number,
  first: DstRun,
  reproCommand: (seed: number) => string,
): Generator<PromiseLike<unknown>, DstCounterexample<M>, unknown> {
  const plan = makeDstPlan(suite, seed);
  let run = yield* simulateDst(suite, plan);
  if (JSON.stringify(run) !== JSON.stringify(first) || run.violation === undefined) {
    throw new Error(
      `DST suite "${suite.name}" is not deterministic: seed ${seed} ran differently the second time. ` +
        "Take time from context.now() and randomness from the random it is given.",
    );
  }
  const { invariant } = run.violation;
  const attempt = function* (candidate: DstPlan<M>) {
    const found = yield* simulateDst(suite, candidate);
    return found.violation?.invariant === invariant ? found : undefined;
  };
  const fewer = yield* shrinkDstPlan(plan, function* (candidate) {
    const found = yield* attempt(candidate);
    run = found ?? run;
    return found !== undefined;
  });
  const smallest = yield* shrinkDstChoices(fewer, run, attempt);
  run = smallest.run;
  const minimal = run.choices === undefined ? fewer : smallest.plan;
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
