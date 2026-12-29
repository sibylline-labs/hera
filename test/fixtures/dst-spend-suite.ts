import type { DstSuite } from "../../src/testing/dst/index.js";

export interface Spend {
  readonly op: "spend";
  readonly amount: number;
}

export const SPEND_CAP = 100;

/** 40 spends racing for one cap. `held` reserves in one slice; without it the check and the charge straddle a yield. */
export const spendSuite = (held: boolean): DstSuite<Spend, undefined, "approved" | "declined"> => ({
  name: held ? "spend-held" : "spend-check-then-charge",
  generate: (random) =>
    Array.from({ length: 40 }, (_, index) => ({
      actor: `agent-${index % 4}`,
      message: { op: "spend" as const, amount: random.int(20, 60) },
    })),
  boot: () => undefined,
  *handle({ storage, step }, { amount }) {
    const charged = () => storage.list<number>("charge:").reduce((sum, [, value]) => sum + value, 0);
    if (storage.get(`charge:${step}`) !== undefined) return "approved";
    if (charged() + amount > SPEND_CAP) return "declined";
    if (!held) yield;
    storage.put(`charge:${step}`, amount);
    yield;
    return "approved";
  },
  invariants: {
    "no-overspend": (world) => {
      const total = world.node().storage.list<number>("charge:").reduce((sum, [, value]) => sum + value, 0);
      return total <= SPEND_CAP || `charged ${total} of ${SPEND_CAP}`;
    },
  },
});
