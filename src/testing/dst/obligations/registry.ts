import type { DstReport } from "../run.js";
import type { DstMessage } from "../types.js";
import { type ActorTurnFencingDstOptions, runActorTurnFencingDst, runActorTurnFencingReport } from "./actor-turn-fencing/index.js";
import { type CustodyDstOptions, runCustodyDst, runCustodyReport } from "./custody/index.js";
import { type ErrandCrashRecoveryDstOptions, runErrandCrashRecoveryDst, runErrandCrashRecoveryReport } from "./errand-crash-recovery/index.js";
import { type PrivateFieldDstOptions, runPrivateFieldDst, runPrivateFieldReport } from "./private-field/index.js";
import type { DstAttestationV1, ObligationRunOptions } from "./shared/attestation.js";
import { runValueConservationDst, runValueConservationReport, type ValueConservationDstOptions } from "./value-conservation/index.js";

/** A `dst-attestation@1` whose result kinds are plain strings, so a suite kept outside this directory fits. */
export type DstEntryAttestation = Omit<DstAttestationV1, "results"> & {
  readonly results: ReadonlyArray<Omit<DstAttestationV1["results"][number], "kind"> & { readonly kind: string }>;
};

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
}

/** Every suite this directory holds, each in its passing mode. */
export const DST_OBLIGATION_SUITES: ReadonlyArray<DstObligationEntry> = [
  {
    name: "private-field",
    kind: "private-field-non-interference",
    mode: "caller-projection",
    report: (o) => runPrivateFieldReport({ ...o, mode: "caller-projection" } satisfies PrivateFieldDstOptions) as DstReport<DstMessage>,
    attest: (o) => runPrivateFieldDst({ ...o, mode: "caller-projection" }),
  },
  {
    name: "custody",
    kind: "custody-taint-and-injection-containment",
    mode: "contained-pipeline",
    report: (o) => runCustodyReport({ ...o, mode: "contained-pipeline" } satisfies CustodyDstOptions) as DstReport<DstMessage>,
    attest: (o) => runCustodyDst({ ...o, mode: "contained-pipeline" }),
  },
  {
    name: "value-conservation",
    kind: "value-conservation",
    mode: "hardened-ledger",
    report: (o) => runValueConservationReport({ ...o, mode: "hardened-ledger" } satisfies ValueConservationDstOptions) as DstReport<DstMessage>,
    attest: (o) => runValueConservationDst({ ...o, mode: "hardened-ledger" }),
  },
  {
    name: "actor-turn-fencing",
    kind: "envoy-actor-turn-fencing",
    mode: "hardened-fence",
    report: (o) => runActorTurnFencingReport({ ...o, mode: "hardened-fence" } satisfies ActorTurnFencingDstOptions) as DstReport<DstMessage>,
    attest: (o) => runActorTurnFencingDst({ ...o, mode: "hardened-fence" }),
  },
  {
    name: "errand-crash-recovery",
    kind: "errand-idempotent-crash-recovery",
    mode: "hardened-workflow",
    report: (o) => runErrandCrashRecoveryReport({ ...o, mode: "hardened-workflow" } satisfies ErrandCrashRecoveryDstOptions) as DstReport<DstMessage>,
    attest: (o) => runErrandCrashRecoveryDst({ ...o, mode: "hardened-workflow" }),
  },
];
