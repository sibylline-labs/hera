import type { DstArbitrary } from "./arbitrary.js";
import { makeDstRandom } from "./prng.js";
import type { DstChoices, DstMessage, DstPlan } from "./types.js";

/** Keeps the choice stream apart from `context.random`, so a replay leaves that stream's draws as they were. */
const CHOICE_STREAM = 0x63_68_6f;

/** Records the draws of one run, taking them from `replay` when the plan carries its own. */
export function makeChoiceRecorder(seed: number, replay: DstChoices | undefined) {
  const drawn = new Map<string, Array<number>>();
  return {
    generatorFor: (step: number, attempt: number, copy: number) => {
      const key = `${step}:${attempt}:${copy}`;
      const random = makeDstRandom(seed, step + 1, attempt, copy, CHOICE_STREAM);
      return <A>(arbitrary: DstArbitrary<A>): A =>
        arbitrary((max) => {
          if (!Number.isInteger(max) || max < 0) throw new Error(`A DST choice needs a max from 0 up, got ${max}`);
          const stream = drawn.get(key) ?? [];
          drawn.set(key, stream);
          const value = replay === undefined ? random.int(0, max) : Math.min(replay[key]?.[stream.length] ?? 0, max);
          stream.push(value);
          return value;
        });
    },
    drawn: (): DstChoices | undefined => (drawn.size === 0 ? undefined : Object.fromEntries(drawn)),
  };
}

/** Every plan with one delivery's draws made simpler: one or two dropped, or one lowered. */
export function* simplerChoices<M extends DstMessage>(plan: DstPlan<M>): Generator<DstPlan<M>> {
  const choices = plan.choices ?? {};
  for (const [key, stream] of Object.entries(choices)) {
    const withStream = (next: ReadonlyArray<number>): DstPlan<M> => ({ ...plan, choices: { ...choices, [key]: next } });
    for (let i = 0; i < stream.length; i += 1) {
      yield withStream([...stream.slice(0, i), ...stream.slice(i + 2)]);
      yield withStream([...stream.slice(0, i), ...stream.slice(i + 1)]);
      const value = stream[i]!;
      for (const lower of new Set([0, Math.floor(value / 2), value - 1])) {
        if (lower >= 0 && lower < value) yield withStream([...stream.slice(0, i), lower, ...stream.slice(i + 1)]);
      }
    }
  }
}
