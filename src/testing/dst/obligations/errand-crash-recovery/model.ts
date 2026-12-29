/** `hardened-workflow` is the workflow as it should be; each other mode plants one class of bug. */
export type ErrandCrashRecoveryMode = "hardened-workflow" | "missing-reconcile-key-bug" | "orphaned-hold-bug";

/** The defects a mode switches on. */
export interface ErrandBugs {
  /** The reconcile key is written after the rail POST, so a crash between the two replays with a new key. */
  readonly lateKey: boolean;
  /** A hold that outlives its TTL is left standing: no refund, and the errand never ends. */
  readonly skipCompensation: boolean;
  /** The refund goes out with no idempotency key, so each replay refunds again. */
  readonly unkeyedRefund: boolean;
}

export const NO_BUGS: ErrandBugs = { lateKey: false, skipCompensation: false, unkeyedRefund: false };

export const MODE_BUGS: Readonly<Record<ErrandCrashRecoveryMode, ErrandBugs>> = {
  "hardened-workflow": NO_BUGS,
  "missing-reconcile-key-bug": { ...NO_BUGS, lateKey: true },
  "orphaned-hold-bug": { ...NO_BUGS, skipCompensation: true },
};

/** How far a workflow has got. Each step is durable, so a replay resumes after the last one it finished. */
export type ErrandState = "new" | "keyed" | "charged" | "acked" | "settled" | "compensated" | "aborted";
export const TERMINAL_STATES: ReadonlyArray<string> = ["settled", "compensated", "aborted"];
export const STATE_RANK: Readonly<Record<ErrandState, number>> = { new: 0, keyed: 1, charged: 2, acked: 3, settled: 4, compensated: 4, aborted: 4 };

export interface ErrandRecord {
  readonly state: ErrandState;
  readonly amount: number;
  readonly key?: string | undefined;
  readonly heldAtMs?: number | undefined;
}

/** The hold on a charge lasts this long, in virtual time, unless the merchant confirms first. */
export const HOLD_TTL_MS = 50;

export type ErrandCrashRecoveryMessage =
  | { readonly op: "start"; readonly errand: string; readonly amount: number; readonly refused: boolean }
  | { readonly op: "merchant-confirms"; readonly errand: string };

/** What a hardened-or-bugged run shares: the defects, and true virtual time, which a clock-skew fault does not move. */
export interface ErrandEnv {
  readonly bugs: ErrandBugs;
  readonly now: () => number;
}
