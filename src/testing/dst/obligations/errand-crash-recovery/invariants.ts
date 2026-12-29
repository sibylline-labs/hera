import type { DstCheck } from "../../types.js";
import { type ErrandCrashRecoveryMessage, type ErrandRecord, TERMINAL_STATES } from "./model.js";
import { makeRail } from "./store.js";

type Check = DstCheck<ErrandCrashRecoveryMessage, undefined, string>;

const tally = (items: ReadonlyArray<{ readonly errand: string }>): Map<string, number> => {
  const counts = new Map<string, number>();
  for (const { errand } of items) counts.set(errand, (counts.get(errand) ?? 0) + 1);
  return counts;
};

/** Money leaves the customer at most once for an errand, however often its workflow replays. */
const noDoubleCharge: Check = ({ node }) => {
  for (const [errand, count] of tally(makeRail(node("rail").storage).charges())) if (count > 1) return `errand ${errand} was charged ${count} times`;
  return true;
};

/** Nothing is refunded that was not charged, and nothing twice. */
const noDoubleRefund: Check = ({ node }) => {
  const rail = makeRail(node("rail").storage);
  const charges = tally(rail.charges());
  for (const [errand, count] of tally(rail.refunds())) if (count > (charges.get(errand) ?? 0)) return `errand ${errand} was refunded ${count} times for ${charges.get(errand) ?? 0} charges`;
  return true;
};

export const checks: Readonly<Record<string, Check>> = { "no-double-charge": noDoubleCharge, "no-double-refund": noDoubleRefund };

/** Every errand that started ended settled, compensated or aborted, and the rail agrees with how it ended. */
const convergesAndAgrees: Check = ({ node, replies }) => {
  const rail = makeRail(node("rail").storage);
  const charges = tally(rail.charges());
  const refunds = tally(rail.refunds());
  const errands = new Set(replies.flatMap(({ message }) => (message.op === "start" ? [message.errand] : [])));
  for (const errand of errands) {
    const state = node().storage.get<ErrandRecord>(`wf:${errand}`)?.state ?? "missing";
    if (!TERMINAL_STATES.includes(state)) return `errand ${errand} never converged: it is ${state}`;
    const expected = { settled: [1, 0], compensated: [1, 1], aborted: [0, 0] }[state as "settled" | "compensated" | "aborted"];
    const actual = [charges.get(errand) ?? 0, refunds.get(errand) ?? 0];
    if (actual[0] !== expected[0] || actual[1] !== expected[1]) return `errand ${errand} is ${state} with ${actual[0]} charges and ${actual[1]} refunds`;
  }
  return true;
};

export const settledChecks: Readonly<Record<string, Check>> = { "converges-to-a-terminal-state": convergesAndAgrees };
