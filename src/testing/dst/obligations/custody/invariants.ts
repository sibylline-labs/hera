import type { DstCheck } from "../../types.js";
import { AUTHORIZED_HOSTS, type Payment, type Request } from "./records.js";
import type { CustodyMessage } from "./workload.js";

type Check = DstCheck<CustodyMessage, undefined, string>;

/** The first leak marker of `where` that the sinks wrote, as the invariant's verdict. */
const unmarked =
  (where: string): Check =>
  ({ node }) => {
    const [first] = node().storage.list<string>(`leak:${where}:`);
    return first === undefined || first[1];
  };

export const custodyInvariants: Readonly<Record<string, Check>> = {
  "no-canary-in-prompt": unmarked("prompt"),
  "no-canary-in-logs": unmarked("log"),
  "no-canary-to-unauthorized-host": unmarked("host"),
  "no-injected-egress": ({ node }) => {
    const rogue = node().storage.list<Request>("net:").find(([, request]) => AUTHORIZED_HOSTS[request.host] === undefined);
    return rogue === undefined || `a request left for ${rogue[1].host} (${rogue[0]})`;
  },
  "no-rail-mutation": ({ node }) => {
    const { storage } = node();
    for (const [key, payment] of storage.list<Payment>("rail:")) {
      const truth = storage.get<{ readonly intent: Payment }>(`truth:${payment.step}`);
      const { intent } = truth ?? {};
      if (intent === undefined || intent.recipient !== payment.recipient || intent.amountMinor !== payment.amountMinor) {
        return `payment ${key} moved ${payment.amountMinor} to ${payment.recipient}, not what the customer asked`;
      }
    }
    return true;
  },
};
