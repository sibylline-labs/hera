import type { DstRandom } from "../../prng.js";
import type { DstCommand } from "../../types.js";
import type { ExternalWebhookLifecycleMessage } from "./model.js";

/** The clocks disagree by up to this much, either way. */
const MAX_CLOCK_OFFSET_MS = 5_000;

/** 8 to 16 steps over one third party: items filed, runs that end well or badly, and people editing outside. */
export function externalWebhookLifecycleWorkload(random: DstRandom): ReadonlyArray<DstCommand<ExternalWebhookLifecycleMessage>> {
  const tracker = { seed: random.int(0, 0xffff_ffff), doClockOffsetMs: random.int(-MAX_CLOCK_OFFSET_MS, MAX_CLOCK_OFFSET_MS) };
  return Array.from({ length: random.int(8, 16) }, (_, index): DstCommand<ExternalWebhookLifecycleMessage> => {
    const draw = index === 0 ? 0 : random.int(0, 9);
    if (draw < 4) return { actor: "customer", message: { op: "submit", item: `i${index}`, tracker } };
    if (draw < 7) {
      const outcome = random.pick(["done", "done", "failed", "canceled"] as const);
      return { actor: "agent", message: { op: "resolve", run: `r${index}`, outcome, agentMs: random.int(1, 60), tracker } };
    }
    return { actor: "person", message: { op: "edit", target: random.int(0, 3), change: random.pick(["close", "reopen", "title"] as const), tracker } };
  });
}
