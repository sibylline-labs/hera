import type { DstRandom } from "../../prng.js";
import type { DstCommand } from "../../types.js";
import type { ErrandCrashRecoveryMessage } from "./model.js";

/** 2 to 4 errands; most are confirmed by the merchant, a few never are, and one in six is refused outright. */
export function errandCrashRecoveryWorkload(random: DstRandom): ReadonlyArray<DstCommand<ErrandCrashRecoveryMessage>> {
  const commands: Array<DstCommand<ErrandCrashRecoveryMessage>> = [];
  const count = random.int(2, 4);
  for (let index = 0; index < count; index += 1) {
    const errand = `e${index}`;
    const refused = random.chance(1 / 6);
    commands.push({ actor: `customer-${index}`, message: { op: "start", errand, amount: random.int(1, 50_000), refused } });
    if (!refused && random.chance(0.7)) commands.push({ actor: "merchant", message: { op: "merchant-confirms", errand } });
  }
  return commands;
}
