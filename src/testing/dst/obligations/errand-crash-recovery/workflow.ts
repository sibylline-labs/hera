import type { DstContext, DstSuspend } from "../../types.js";
import { type ErrandCrashRecoveryMessage, type ErrandEnv, HOLD_TTL_MS, TERMINAL_STATES } from "./model.js";
import { makeRail, makeWorkflowStore } from "./store.js";

type Start = Extract<ErrandCrashRecoveryMessage, { op: "start" }>;

/**
 * An errand's workflow: write the reconcile key, charge the rail under it, acknowledge, wait for the merchant
 * within the hold's TTL, then settle or refund. Every step is recorded, so the delivery that replays after a
 * crash resumes after the last step that finished, and the key it reuses makes a repeated POST a no-op.
 */
export function* errandWorkflow(context: DstContext<undefined>, env: ErrandEnv, message: Start): Generator<DstSuspend, string, unknown> {
  const { bugs } = env;
  const store = makeWorkflowStore(context.storage);
  const rail = makeRail(context.peer("rail").storage);
  const done = (): string | undefined => {
    const state = store.load(message.errand)!.state;
    return TERMINAL_STATES.includes(state) ? state : undefined;
  };
  store.create(message.errand, message.amount);
  const fresh = `rk_${message.errand}_${context.random.int(0, 0xffff_ffff).toString(16)}`;
  if (store.load(message.errand)!.key === undefined && !bugs.lateKey) store.advance(message.errand, "keyed", { key: fresh });
  yield;
  if (done() !== undefined) return done()!;
  if (message.refused) {
    store.advance(message.errand, "aborted");
    return "aborted";
  }
  const key = store.load(message.errand)!.key ?? fresh;
  if (store.load(message.errand)!.state === "new" || store.load(message.errand)!.state === "keyed") {
    rail.charge(key, message.errand, message.amount);
    yield;
    store.advance(message.errand, "charged", { key, heldAtMs: env.now() });
    yield;
  }
  store.advance(message.errand, "acked");
  yield;
  while (done() === undefined && !store.confirmed(message.errand) && env.now() - store.load(message.errand)!.heldAtMs! < HOLD_TTL_MS) yield 10;
  if (done() !== undefined) return done()!;
  if (store.confirmed(message.errand) && env.now() - store.load(message.errand)!.heldAtMs! < HOLD_TTL_MS) {
    store.advance(message.errand, "settled");
    return "settled";
  }
  if (bugs.skipCompensation) return "expired";
  rail.refund(bugs.unkeyedRefund ? undefined : `${key}:refund`, message.errand);
  yield;
  store.advance(message.errand, "compensated");
  return "compensated";
}
