import type { ExternalEntityEvent } from "../../twins/external-entity.js";
import type { DstSuspend } from "../../types.js";
import { drain } from "../shared/drain.js";
import { rowKey } from "./lifecycle.js";
import type { LifecycleObject } from "./object.js";

/** One webhook. An untimed one cannot be ordered, so the entity is read instead. */
function* receive({ rows, storage, tracker, bugs, learn }: LifecycleObject, event: ExternalEntityEvent): Generator<DstSuspend, void, unknown> {
  const { entityId: id, state, updatedAtMs } = event;
  if (bugs.reopensOnOpenEvent && state === "open" && rows.read(id)?.state === "settled") {
    storage.put(rowKey(id), { state: "open", run: null });
  }
  if (updatedAtMs !== undefined) return learn({ id, state, updatedAtMs });
  yield;
  const entity = tracker.get(id);
  yield;
  if (entity !== undefined) learn(entity);
}

/**
 * Takes each webhook as it falls due and acknowledges it a yield later, so a crash between the two brings it
 * back. Every delivery ends here: several take webhooks at once, and the last one leaves none waiting.
 */
export function* receiveWebhooks(object: LifecycleObject): Generator<DstSuspend, void, unknown> {
  yield* drain(object.tracker.webhooks, object.now, (event) => receive(object, event));
}
