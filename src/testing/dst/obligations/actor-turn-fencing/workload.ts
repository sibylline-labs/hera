import type { DstRandom } from "../../prng.js";
import type { DstCommand } from "../../types.js";
import type { ActorTurnFencingMessage } from "./model.js";

/** 3 to 5 intents, each woken 1 to 3 times by HTTP or the queue, the wakes shuffled so they overlap. */
export function actorTurnFencingWorkload(random: DstRandom): ReadonlyArray<DstCommand<ActorTurnFencingMessage>> {
  const wakes: Array<DstCommand<ActorTurnFencingMessage>> = [];
  const intents = random.int(3, 5);
  for (let index = 0; index < intents; index += 1) {
    const amount = random.int(1, 50_000);
    for (let copy = random.int(1, 3); copy > 0; copy -= 1) {
      const source = random.pick(["http", "queue"] as const);
      wakes.push({ actor: `${source}-${copy}`, message: { op: "wake", intent: `i${index}`, amount, source } });
    }
  }
  for (let end = wakes.length - 1; end > 0; end -= 1) {
    const other = random.int(0, end);
    [wakes[end], wakes[other]] = [wakes[other]!, wakes[end]!];
  }
  return wakes;
}
