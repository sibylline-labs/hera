/** `hardened-fence` holds all invariants; each `*-bug` mode disables one defence. */
export type ExternalResourceLifecycleMode =
  | "hardened-fence"
  | "scalar-hold-clear-bug"
  | "missing-revoke-tombstone-bug"
  | "cold-revoke-skip-bug"
  | "early-purge-bug"
  | "missing-hop-recheck-bug";

/** The defences each mutant removes. */
export interface ResourceLifecycleBugs {
  /** A subsequent non-timeout attempt clears the shared scalar hold, erasing an earlier timed-out RPC's fence. */
  readonly scalarHoldClear: boolean;
  /** The grant object writes no revocation tombstone when revoking a run id it has not provisioned yet. */
  readonly missingRevokeTombstone: boolean;
  /** The grant object skips writing a tombstone when its storage has not yet been initialised. */
  readonly coldRevokeSkip: boolean;
  /** `purge` wipes storage immediately without waiting for open attempt or timeout fences to drain. */
  readonly earlyPurge: boolean;
  /** A multi-hop attempt does not re-check its fence between compute creation and grant provisioning. */
  readonly missingHopRecheck: boolean;
}

export const NO_RESOURCE_BUGS: ResourceLifecycleBugs = {
  scalarHoldClear: false,
  missingRevokeTombstone: false,
  coldRevokeSkip: false,
  earlyPurge: false,
  missingHopRecheck: false,
};

export const RESOURCE_MODE_BUGS: Readonly<Record<ExternalResourceLifecycleMode, ResourceLifecycleBugs>> = {
  "hardened-fence": NO_RESOURCE_BUGS,
  "scalar-hold-clear-bug": { ...NO_RESOURCE_BUGS, scalarHoldClear: true },
  "missing-revoke-tombstone-bug": { ...NO_RESOURCE_BUGS, missingRevokeTombstone: true },
  "cold-revoke-skip-bug": { ...NO_RESOURCE_BUGS, coldRevokeSkip: true },
  "early-purge-bug": { ...NO_RESOURCE_BUGS, earlyPurge: true },
  "missing-hop-recheck-bug": { ...NO_RESOURCE_BUGS, missingHopRecheck: true },
};

export const ATTEMPT_TIMEOUT_MS = 60;
export const FENCE_LEASE_MS = 120;

export type StallKind = "none" | "compute" | "grant";

export type ExternalResourceLifecycleMessage =
  | {
      readonly op: "step";
      readonly runId: string;
      readonly startDelayMs: number;
      readonly stallKind: StallKind;
      readonly lookupMissing: boolean;
      readonly lookupUnavailable: boolean;
    }
  | { readonly op: "cancel"; readonly runId: string; readonly startDelayMs: number }
  | { readonly op: "purge"; readonly runId: string; readonly startDelayMs: number }
  | { readonly op: "settle"; readonly runId: string; readonly startDelayMs: number };
