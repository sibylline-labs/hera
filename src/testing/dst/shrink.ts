import type { DstMessage, DstPlan } from "./types.js";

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
