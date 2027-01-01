import type { DstReport } from "../run.js";
import type { DstMessage } from "../types.js";
import { type ActorTurnFencingDstOptions, runActorTurnFencingDst, runActorTurnFencingReport } from "./actor-turn-fencing/index.js";
import { type CustodyDstOptions, runCustodyDst, runCustodyReport } from "./custody/index.js";
import { type ErrandCrashRecoveryDstOptions, runErrandCrashRecoveryDst, runErrandCrashRecoveryReport } from "./errand-crash-recovery/index.js";
import {
  type ExternalResourceLifecycleDstOptions,
  runExternalResourceLifecycleDst,
  runExternalResourceLifecycleReport,
} from "./external-resource-lifecycle/index.js";
import {
  type ExternalWebhookLifecycleDstOptions,
  runExternalWebhookLifecycleDst,
  runExternalWebhookLifecycleReport,
} from "./external-webhook-lifecycle/index.js";
import { type PrivateFieldDstOptions, runPrivateFieldDst, runPrivateFieldReport } from "./private-field/index.js";
import type { DstAttestationV1, ObligationRunOptions } from "./shared/attestation.js";
import { runValueConservationDst, runValueConservationReport, type ValueConservationDstOptions } from "./value-conservation/index.js";

/** A `dst-attestation@1` whose result kinds are plain strings, so a suite kept outside this directory fits. */
export type DstEntryAttestation = Omit<DstAttestationV1, "results"> & {
  readonly results: ReadonlyArray<Omit<DstAttestationV1["results"][number], "kind"> & { readonly kind: string }>;
};

/** A named defect of a suite, and the invariant that has to catch it. */
export interface DstMutant {
  readonly name: string;
  readonly invariant: string;
  readonly report: (options: ObligationRunOptions) => DstReport<DstMessage>;
}

const mutant = <M extends DstMessage>(name: string, invariant: string, run: (options: ObligationRunOptions) => DstReport<M>): DstMutant => ({
  name,
  invariant,
  report: run as DstMutant["report"],
});

/** One obligation suite in the mode that must pass, runnable the same way whatever it checks. */
export interface DstObligationEntry {
  /** The key of the suite in `dst-regressions.json`. */
  readonly name: string;
  /** The obligation's `dst-attestation@1` kind. */
  readonly kind: string;
  /** The mode that must pass. */
  readonly mode: string;
  /** The suite over the options' seeds, its regression seeds first. */
  readonly report: (options: ObligationRunOptions) => DstReport<DstMessage>;
  /** The same run, as an attestation. */
  readonly attest: (options: ObligationRunOptions) => DstEntryAttestation;
  /** Broken variants of the suite. Each must fail on its invariant, so the suite is known to be able to fail. */
  readonly mutants: ReadonlyArray<DstMutant>;
}

/** Every suite this directory holds, each in its passing mode. */
export const DST_OBLIGATION_SUITES: ReadonlyArray<DstObligationEntry> = [
  {
    name: "private-field",
    kind: "private-field-non-interference",
    mode: "caller-projection",
    report: (o) => runPrivateFieldReport({ ...o, mode: "caller-projection" } satisfies PrivateFieldDstOptions) as DstReport<DstMessage>,
    attest: (o) => runPrivateFieldDst({ ...o, mode: "caller-projection" }),
    mutants: [
      mutant("vulnerable-post-filter", "response-independent-of-private-fields", (o) => runPrivateFieldReport({ ...o, mode: "vulnerable-post-filter" })),
    ],
  },
  {
    name: "custody",
    kind: "custody-taint-and-injection-containment",
    mode: "contained-pipeline",
    report: (o) => runCustodyReport({ ...o, mode: "contained-pipeline" } satisfies CustodyDstOptions) as DstReport<DstMessage>,
    attest: (o) => runCustodyDst({ ...o, mode: "contained-pipeline" }),
    mutants: [
      mutant("vulnerable-pipeline", "no-canary-in-prompt", (o) => runCustodyReport({ ...o, mode: "vulnerable-pipeline" })),
    ],
  },
  {
    name: "value-conservation",
    kind: "value-conservation",
    mode: "hardened-ledger",
    report: (o) => runValueConservationReport({ ...o, mode: "hardened-ledger" } satisfies ValueConservationDstOptions) as DstReport<DstMessage>,
    attest: (o) => runValueConservationDst({ ...o, mode: "hardened-ledger" }),
    mutants: [
      mutant("rounding-bug", "entries-balance", (o) => runValueConservationReport({ ...o, mode: "rounding-bug" })),
      mutant("double-release-bug", "no-negative-balance", (o) => runValueConservationReport({ ...o, mode: "double-release-bug" })),
      mutant("missing-reconcile-key-bug", "no-negative-balance", (o) => runValueConservationReport({ ...o, mode: "missing-reconcile-key-bug" })),
    ],
  },
  {
    name: "actor-turn-fencing",
    kind: "envoy-actor-turn-fencing",
    mode: "hardened-fence",
    report: (o) => runActorTurnFencingReport({ ...o, mode: "hardened-fence" } satisfies ActorTurnFencingDstOptions) as DstReport<DstMessage>,
    attest: (o) => runActorTurnFencingDst({ ...o, mode: "hardened-fence" }),
    mutants: [
      mutant("input-gate-reentry-bug", "no-stale-turn-reaches-rail", (o) => runActorTurnFencingReport({ ...o, mode: "input-gate-reentry-bug" })),
      mutant("unkeyed-rail-bug", "at-most-one-mutation-per-intent", (o) => runActorTurnFencingReport({ ...o, mode: "unkeyed-rail-bug" })),
    ],
  },
  {
    name: "errand-crash-recovery",
    kind: "errand-idempotent-crash-recovery",
    mode: "hardened-workflow",
    report: (o) => runErrandCrashRecoveryReport({ ...o, mode: "hardened-workflow" } satisfies ErrandCrashRecoveryDstOptions) as DstReport<DstMessage>,
    attest: (o) => runErrandCrashRecoveryDst({ ...o, mode: "hardened-workflow" }),
    mutants: [
      mutant("missing-reconcile-key-bug", "no-double-charge", (o) => runErrandCrashRecoveryReport({ ...o, mode: "missing-reconcile-key-bug" })),
      mutant("orphaned-hold-bug", "converges-to-a-terminal-state", (o) => runErrandCrashRecoveryReport({ ...o, mode: "orphaned-hold-bug" })),
    ],
  },
  {
    name: "external-webhook-lifecycle",
    kind: "external-webhook-lifecycle",
    mode: "hardened-lifecycle",
    report: (o) => runExternalWebhookLifecycleReport({ ...o, mode: "hardened-lifecycle" } satisfies ExternalWebhookLifecycleDstOptions) as DstReport<DstMessage>,
    attest: (o) => runExternalWebhookLifecycleDst({ ...o, mode: "hardened-lifecycle" }),
    mutants: [
      mutant("dual-clock-watermark", "watermark-is-external", (o) => runExternalWebhookLifecycleReport({ ...o, mode: "dual-clock-watermark" })),
      mutant("cross-invocation-adopt", "no-filing-after-leaving-open", (o) => runExternalWebhookLifecycleReport({ ...o, mode: "cross-invocation-adopt" })),
      mutant("stale-echo-reopen", "settled-stays-settled", (o) => runExternalWebhookLifecycleReport({ ...o, mode: "stale-echo-reopen" })),
      mutant("first-page-shadow", "no-mint-past-an-open-entity", (o) => runExternalWebhookLifecycleReport({ ...o, mode: "first-page-shadow" })),
      mutant("stuck-run", "runs-converge", (o) => runExternalWebhookLifecycleReport({ ...o, mode: "stuck-run" })),
      mutant("stale-run-release", "a-run-keeps-its-entity", (o) => runExternalWebhookLifecycleReport({ ...o, mode: "stale-run-release" })),
      mutant("stale-run-close", "only-the-holder-closes", (o) => runExternalWebhookLifecycleReport({ ...o, mode: "stale-run-close" })),
      mutant("failed-run-settles", "settles-only-when-closed-outside", (o) => runExternalWebhookLifecycleReport({ ...o, mode: "failed-run-settles" })),
      mutant("early-item-check", "each-item-filed-once", (o) => runExternalWebhookLifecycleReport({ ...o, mode: "early-item-check" })),
    ],
  },
  {
    name: "external-resource-lifecycle",
    kind: "external-resource-lifecycle",
    mode: "hardened-fence",
    report: (o) =>
      runExternalResourceLifecycleReport({ ...o, mode: "hardened-fence" } satisfies ExternalResourceLifecycleDstOptions) as DstReport<DstMessage>,
    attest: (o) => runExternalResourceLifecycleDst({ ...o, mode: "hardened-fence" }),
    mutants: [
      mutant("scalar-hold-clear-bug", "no-orphan-compute-after-settle", (o) =>
        runExternalResourceLifecycleReport({ ...o, mode: "scalar-hold-clear-bug" })
      ),
      mutant("missing-revoke-tombstone-bug", "no-late-provision-after-revoke", (o) =>
        runExternalResourceLifecycleReport({ ...o, mode: "missing-revoke-tombstone-bug" })
      ),
      mutant("cold-revoke-skip-bug", "no-late-provision-after-revoke", (o) =>
        runExternalResourceLifecycleReport({ ...o, mode: "cold-revoke-skip-bug" })
      ),
      mutant("early-purge-bug", "no-purge-while-fence-open", (o) =>
        runExternalResourceLifecycleReport({ ...o, mode: "early-purge-bug" })
      ),
      mutant("missing-hop-recheck-bug", "no-second-hop-after-cancel", (o) =>
        runExternalResourceLifecycleReport({ ...o, mode: "missing-hop-recheck-bug" })
      ),
    ],
  },
];
