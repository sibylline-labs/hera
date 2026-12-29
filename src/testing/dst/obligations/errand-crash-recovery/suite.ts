import type { DstSuite } from "../../types.js";
import { checks, settledChecks } from "./invariants.js";
import { type ErrandBugs, type ErrandCrashRecoveryMessage, type ErrandCrashRecoveryMode, type ErrandEnv, MODE_BUGS } from "./model.js";
import { makeWorkflowStore } from "./store.js";
import { errandWorkflow } from "./workflow.js";
import { errandCrashRecoveryWorkload } from "./workload.js";

export interface ErrandCrashRecoverySuiteOptions {
  readonly mode: ErrandCrashRecoveryMode;
  /** The defects to plant. Default: those of `mode`. */
  readonly bugs?: ErrandBugs | undefined;
}

/**
 * An errand workflow that charges a money rail and waits for a merchant. The kernel kills and replays its
 * deliveries at each suspension, and delays, reorders and duplicates them. No errand may be charged or refunded
 * twice, and each must end settled, compensated or aborted, with the rail agreeing.
 */
export function errandCrashRecoverySuite(options: ErrandCrashRecoverySuiteOptions): DstSuite<ErrandCrashRecoveryMessage, undefined, string> {
  let trueNow = 0;
  const env: ErrandEnv = { bugs: options.bugs ?? MODE_BUGS[options.mode], now: () => trueNow };
  return {
    name: `errand-crash-recovery/${options.mode}`,
    generate: errandCrashRecoveryWorkload,
    boot: () => undefined,
    onClock: (nowMs) => {
      trueNow = nowMs;
    },
    handle: (context, message) => {
      if (message.op === "merchant-confirms") {
        makeWorkflowStore(context.storage).confirm(message.errand);
        return (function* () {
          return "noted";
        })();
      }
      return errandWorkflow(context, env, message);
    },
    invariants: checks,
    settled: settledChecks,
  };
}
