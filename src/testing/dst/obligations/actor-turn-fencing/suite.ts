import type { DstSuite } from "../../types.js";
import { wake } from "./handler.js";
import { checks, settledChecks } from "./invariants.js";
import { type ActorTurnFencingMessage, type ActorTurnFencingMode, type FencingBugs, MODE_BUGS } from "./model.js";
import { actorTurnFencingWorkload } from "./workload.js";

export interface ActorTurnFencingSuiteOptions {
  readonly mode: ActorTurnFencingMode;
  /** The defects to plant. Default: those of `mode`. */
  readonly bugs?: FencingBugs | undefined;
}

/**
 * An actor Durable Object that calls a model before it moves money. Wakes for the same intent, over HTTP and
 * the queue, interleave while one waits on the model, and the kernel delays, reorders, duplicates and crashes
 * them. The rail must see at most one mutation per intent, and never from a turn that was overtaken.
 */
export function actorTurnFencingSuite(options: ActorTurnFencingSuiteOptions): DstSuite<ActorTurnFencingMessage, undefined, string> {
  const bugs = options.bugs ?? MODE_BUGS[options.mode];
  return {
    name: `actor-turn-fencing/${options.mode}`,
    generate: actorTurnFencingWorkload,
    boot: () => undefined,
    handle: (context, message) => wake(context, bugs, message),
    invariants: checks,
    settled: settledChecks,
  };
}
