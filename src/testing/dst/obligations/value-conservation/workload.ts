import type { DstCommand } from "../../types.js";
import type { DstRandom } from "../../prng.js";
import type { ErrandLeg, ValueConservationMessage } from "./model.js";

export const MERCHANTS = ["m_a", "m_b", "m_c"] as const;

function errandLegs(random: DstRandom): ReadonlyArray<ErrandLeg> {
  const count = random.int(1, 3);
  return MERCHANTS.slice(0, count).map((merchant) => ({ merchant, variantId: random.pick(["v1", "v2"]), quantity: random.int(1, 4) }));
}

/** 6 to 10 customer messages over one seed's twins: funding, spends, multi-merchant errands and payouts, close enough in time to overlap. */
export function valueConservationWorkload(random: DstRandom): ReadonlyArray<DstCommand<ValueConservationMessage>> {
  const twinSeed = random.int(0, 0xffff_ffff);
  return Array.from({ length: random.int(6, 10) }, (_, index): DstCommand<ValueConservationMessage> => {
    const id = `i${index}`;
    const op = random.pick(["fund", "spend", "spend", "errand", "errand", "pay", "pay"] as const);
    const message: ValueConservationMessage =
      op === "fund"
        ? { op, id, amount: random.int(1, 40_000), twinSeed }
        : op === "spend"
          ? { op, id, amount: random.int(1, 30_000), twinSeed }
          : op === "errand"
            ? { op, id, legs: errandLegs(random), twinSeed }
            : { op, id, amount: random.int(1, 30_000), currency: random.pick(["EUR", "GBP", "USDC"] as const), twinSeed };
    return { actor: `customer-${index % 3}`, message };
  });
}
