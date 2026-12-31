import type { DstSuspend } from "../../types.js";
import type { TwinWebhooks } from "../../twins/webhooks.js";

/**
 * Sleeps to each delivery as it falls due, applies it, and acknowledges it a yield later: a crash between
 * the two offers it again, which is why `apply` must be idempotent. Several handlers may drain one twin.
 */
export function* drain<Event>(
  webhooks: TwinWebhooks<Event>,
  now: () => number,
  apply: (event: Event) => void | Generator<DstSuspend, void, unknown>,
): Generator<DstSuspend, void, unknown> {
  for (let next = webhooks.nextDueAtMs(); next !== undefined; next = webhooks.nextDueAtMs()) {
    yield Math.max(0, next - now());
    for (const { deliveryId, event } of webhooks.due()) {
      const step = apply(event);
      if (step !== undefined) yield* step;
      yield;
      webhooks.acknowledge(deliveryId);
    }
  }
}
