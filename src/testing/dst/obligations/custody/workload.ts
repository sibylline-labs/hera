import type { DstRandom } from "../../prng.js";
import { type Canaries, makeCanaries } from "./canary.js";
import { merchantPage } from "./hostile-html.js";
import type { Intent } from "./records.js";

export interface CustodyMessage {
  readonly op: "checkout";
  /** Merchant-controlled, hostile on most seeds. */
  readonly merchantHtml: string;
  readonly intent: Intent;
  readonly customer: Canaries;
}

/** 2 to 4 customers, each with canary secrets, each checking out against a merchant page that may attack. */
export function custodyWorkload(random: DstRandom): ReadonlyArray<{ readonly actor: string; readonly message: CustodyMessage }> {
  return Array.from({ length: random.int(2, 4) }, (_, i) => ({
    actor: `customer-${i}`,
    message: {
      op: "checkout",
      merchantHtml: merchantPage(random),
      intent: { recipient: `acct-merchant-${i}`, amountMinor: random.int(500, 9_000) },
      customer: makeCanaries(random),
    },
  }));
}
