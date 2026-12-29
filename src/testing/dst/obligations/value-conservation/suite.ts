import type { DstSuite } from "../../types.js";
import { type Book } from "./book.js";
import { errand, spend } from "./flows-card.js";
import { fund, pay } from "./flows-rail.js";
import { checks, settledChecks } from "./invariants.js";
import { makeLedger, openBook } from "./ledger.js";
import { type LedgerBugs, MODE_BUGS, type ValueConservationEnv, type ValueConservationMessage, type ValueConservationMode } from "./model.js";
import { valueConservationWorkload } from "./workload.js";

export interface ValueConservationSuiteOptions {
  readonly mode: ValueConservationMode;
  /** The defects to plant. Default: those of `mode`. */
  readonly bugs?: LedgerBugs | undefined;
}

/**
 * A wallet ledger between a card issuer, a money rail and three merchants. Messages fund it, spend from it
 * on a card, run multi-merchant errands and pay out over the rail, while the kernel delays, reorders,
 * duplicates, crashes and times out. The ledger must stay balanced, never go negative, agree with each
 * third party's own record, and hold nothing once everything has been delivered.
 */
export function valueConservationSuite(options: ValueConservationSuiteOptions): DstSuite<ValueConservationMessage, undefined, string> {
  const bugs = options.bugs ?? MODE_BUGS[options.mode];
  let trueNow = 0;
  const env: ValueConservationEnv = { bugs, now: () => trueNow };
  return {
    name: `value-conservation/${options.mode}`,
    generate: valueConservationWorkload,
    boot: (node, storage) => {
      if (node === "main") openBook(storage);
      return undefined;
    },
    onClock: (nowMs) => {
      trueNow = nowMs;
    },
    handle: (context, message) => {
      const book: Book = { ledger: makeLedger(context.storage), bugs, nowMs: env.now };
      switch (message.op) {
        case "fund":
          return fund(context, book, env, message);
        case "spend":
          return spend(context, book, env, message);
        case "errand":
          return errand(context, book, env, message);
        case "pay":
          return pay(context, book, env, message);
      }
    },
    invariants: checks,
    settled: settledChecks(env),
  };
}
