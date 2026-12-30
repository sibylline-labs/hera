import { simplerChoices } from "./choices.js";
import type { DstChoices, DstMessage, DstPlan, DstRun } from "./types.js";

/** One thing the shrinker can drop: a step, or only the fault on it. */
interface Atom {
  readonly step: number;
  readonly part: "step" | "fault";
}

function atomsOf<M extends DstMessage>(plan: DstPlan<M>): ReadonlyArray<Atom> {
  return plan.steps.flatMap(({ step, fault }): Array<Atom> =>
    fault === undefined ? [{ step, part: "step" }] : [{ step, part: "step" }, { step, part: "fault" }],
  );
}

function keepAtoms<M extends DstMessage>(plan: DstPlan<M>, atoms: ReadonlyArray<Atom>): DstPlan<M> {
  const kept = new Set(atoms.map(({ step, part }) => `${part}:${step}`));
  return {
    seed: plan.seed,
    steps: plan.steps
      .filter(({ step }) => kept.has(`step:${step}`))
      .map((planned) => (kept.has(`fault:${planned.step}`) ? planned : { ...planned, fault: undefined })),
  };
}

/**
 * Delta-shrinks a failing plan: drops ever smaller chunks of steps and faults while `fails` stays true.
 * It ends on a pass over single atoms that drops nothing, so removing any one step or fault from the
 * answer makes the failure go away.
 */
export function* shrinkDstPlan<M extends DstMessage>(
  plan: DstPlan<M>,
  fails: (candidate: DstPlan<M>) => Generator<PromiseLike<unknown>, boolean, unknown>,
): Generator<PromiseLike<unknown>, DstPlan<M>, unknown> {
  let atoms = atomsOf(plan);
  let size = Math.ceil(atoms.length / 2);
  for (;;) {
    let dropped = false;
    for (let start = 0; start < atoms.length; ) {
      const candidate = [...atoms.slice(0, start), ...atoms.slice(start + size)];
      if (yield* fails(keepAtoms(plan, candidate))) {
        atoms = candidate;
        dropped = true;
      } else {
        start += size;
      }
    }
    if (size > 1) size = Math.ceil(size / 2);
    else if (!dropped) return keepAtoms(plan, atoms);
  }
}

/** Draw count, then their total: the order a shrunk choice stream goes down in. */
function lighter(next: DstChoices | undefined, than: DstChoices | undefined): boolean {
  const [a, b] = [next, than].map((choices) => Object.values(choices ?? {}).flat());
  const total = (values: ReadonlyArray<number>) => values.reduce((sum, value) => sum + value, 0);
  return a!.length < b!.length || (a!.length === b!.length && total(a!) < total(b!));
}

/**
 * Shrinks the recorded draws of a failing plan. `attempt` answers the run of a candidate that still
 * fails, else `undefined`. Each accepted run draws fewer values or a smaller total, so it ends.
 */
export function* shrinkDstChoices<M extends DstMessage>(
  plan: DstPlan<M>,
  run: DstRun,
  attempt: (candidate: DstPlan<M>) => Generator<PromiseLike<unknown>, DstRun | undefined, unknown>,
): Generator<PromiseLike<unknown>, { readonly plan: DstPlan<M>; readonly run: DstRun }, unknown> {
  let best = { plan: { ...plan, choices: run.choices }, run };
  search: while (best.run.choices !== undefined) {
    for (const candidate of simplerChoices(best.plan)) {
      const found = yield* attempt(candidate);
      if (found === undefined || !lighter(found.choices, best.run.choices)) continue;
      best = { plan: { ...plan, choices: found.choices ?? {} }, run: found };
      continue search;
    }
    break;
  }
  return best;
}
