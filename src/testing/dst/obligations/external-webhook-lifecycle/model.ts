import type { LifecycleFunnel } from "./lifecycle.js";
import type { DoStorage } from "../../storage.js";

/** `hardened-lifecycle` is the object as it should be; each other mode plants one defect. */
export type ExternalWebhookLifecycleMode =
  | "hardened-lifecycle"
  | "dual-clock-watermark"
  | "cross-invocation-adopt"
  | "stale-echo-reopen"
  | "first-page-shadow"
  | "stuck-run"
  | "stale-run-release"
  | "stale-run-close"
  | "failed-run-settles"
  | "early-item-check";

/** The defects a mode switches on. */
export interface LifecycleBugs {
  /** The object writes its own clock into the external watermark before it sends its change. */
  readonly wallClockWatermark: boolean;
  /** Filing takes an entity a run holds: the lock was in memory, and it went when the run was dispatched. */
  readonly adoptsClaimed: boolean;
  /** Any webhook that shows the entity open reopens it, whatever its age. */
  readonly reopensOnOpenEvent: boolean;
  /** The lookup reads one page, so an entity it may not use hides the next one. */
  readonly firstPageOnly: boolean;
  /** A failed or canceled run ends without giving its entity back. */
  readonly keepsFailedClaim: boolean;
  /** A run gives its entity back without asking whether it still holds it. */
  readonly ignoresHolder: boolean;
  /** A run sends its change without asking whether it still holds the entity. */
  readonly closesUnheld: boolean;
  /** A failed or canceled run settles its entity, though nobody closed it outside. */
  readonly settlesFailedRun: boolean;
  /** Whether an item is filed already is asked before the lookup, and not again after it. */
  readonly earlyItemCheck: boolean;
}

export const NO_BUGS: LifecycleBugs = {
  wallClockWatermark: false,
  adoptsClaimed: false,
  reopensOnOpenEvent: false,
  firstPageOnly: false,
  keepsFailedClaim: false,
  ignoresHolder: false,
  closesUnheld: false,
  settlesFailedRun: false,
  earlyItemCheck: false,
};

export const MODE_BUGS: Readonly<Record<ExternalWebhookLifecycleMode, LifecycleBugs>> = {
  "hardened-lifecycle": NO_BUGS,
  "dual-clock-watermark": { ...NO_BUGS, wallClockWatermark: true },
  "cross-invocation-adopt": { ...NO_BUGS, adoptsClaimed: true },
  "stale-echo-reopen": { ...NO_BUGS, reopensOnOpenEvent: true },
  "first-page-shadow": { ...NO_BUGS, firstPageOnly: true },
  "stuck-run": { ...NO_BUGS, keepsFailedClaim: true },
  "stale-run-release": { ...NO_BUGS, ignoresHolder: true },
  "stale-run-close": { ...NO_BUGS, closesUnheld: true },
  "failed-run-settles": { ...NO_BUGS, settlesFailedRun: true },
  "early-item-check": { ...NO_BUGS, earlyItemCheck: true },
};

/** The third party of one run: drawn once per seed and carried by every message. */
export interface TrackerDraw {
  readonly seed: number;
  readonly doClockOffsetMs: number;
}

export type ExternalWebhookLifecycleMessage = { readonly tracker: TrackerDraw } & (
  | { readonly op: "submit"; readonly item: string }
  /** Hands the oldest open entity to an agent. `agentMs` later another invocation learns how the run ended. */
  | { readonly op: "resolve"; readonly run: string; readonly outcome: "done" | "failed" | "canceled"; readonly agentMs: number }
  /** Someone changes an entity in the third party's own screen. `target` counts entities from the oldest, and wraps. */
  | { readonly op: "edit"; readonly target: number; readonly change: "close" | "reopen" | "title" }
);

export type LifecycleMessageOf<Op extends ExternalWebhookLifecycleMessage["op"]> = Extract<ExternalWebhookLifecycleMessage, { readonly op: Op }>;

/** What every delivery of a run shares: the defects, true time, and how the lifecycle rows are written. */
export interface LifecycleEnv {
  readonly bugs: LifecycleBugs;
  readonly now: () => number;
  readonly funnel: (storage: DoStorage) => LifecycleFunnel;
}
