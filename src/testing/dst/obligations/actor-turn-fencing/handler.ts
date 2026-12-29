import type { DstContext, DstSuspend } from "../../types.js";
import type { FencingBugs, WakeMessage } from "./model.js";
import { makeStepStore, postRail } from "./store.js";

/**
 * One turn. The model call between claiming the turn and acting on it is where a Durable Object's input
 * gate opens: other wakes for the same intent run there. After it the turn must be the current one, and
 * its rail mutation carries the intent as its key, so a replay after a crash cannot apply it twice.
 */
export function* wake(context: DstContext<undefined>, bugs: FencingBugs, message: WakeMessage): Generator<DstSuspend, string, unknown> {
  const store = makeStepStore(context.storage);
  const rail = context.peer("rail").storage;
  if (store.isDone(message.intent)) return "already-done";
  const turn = store.claimTurn(message.intent);
  yield context.random.int(1, 20);
  if (!bugs.noFence) {
    if (store.isDone(message.intent)) return "already-done";
    if (store.currentTurn(message.intent) !== turn) return "stale-turn";
  }
  postRail(rail, message.intent, turn, store.currentTurn(message.intent), !bugs.unkeyedRail);
  yield;
  store.markDone(message.intent);
  return "done";
}
