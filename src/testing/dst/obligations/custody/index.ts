import { type DstReport, runDst } from "../../run.js";
import { attestObligation, type DstAttestationV1, type ObligationRunOptions } from "../shared/attestation.js";
import { type CustodyMode, custodySuite } from "./suite.js";
import type { CustodyMessage } from "./workload.js";

/** The id of the `custody-taint-and-injection-containment` obligation on the vault worker. */
export const CUSTODY_OBLIGATION_ID = "4e0c1394dccc171007cc7cfd496309be4b5100627f98831134e8d53c1837d8e9";
export const CUSTODY_KIND = "custody-taint-and-injection-containment";

export interface CustodyDstOptions extends ObligationRunOptions {
  readonly mode: CustodyMode;
}

/** The kernel report of a run, for its full trace; `runCustodyDst` wraps it as an attestation. */
export function runCustodyReport(options: CustodyDstOptions): DstReport<CustodyMessage> {
  return runDst(custodySuite({ mode: options.mode }), { seeds: { start: options.seed, count: options.count }, regressionSeeds: options.regressionSeeds });
}

/**
 * Runs the custody and injection-containment obligation over `count` seeds from `seed` and answers a
 * `dst-attestation@1`. `vulnerable-pipeline` is expected to fail with a shrunk counterexample,
 * `contained-pipeline` to pass.
 */
export function runCustodyDst(options: CustodyDstOptions): DstAttestationV1 {
  return attestObligation(
    { obligationId: CUSTODY_OBLIGATION_ID, kind: CUSTODY_KIND, revision: "custody-taint-and-injection-containment-dst@1" },
    runCustodyReport(options),
    options,
    options.mode,
  );
}

export { type Canaries, canariesIn, carries, makeCanaries } from "./canary.js";
export { ALL_HOLES, type CustodyHoles, type CustodyMode, type CustodySuiteOptions, custodySuite, MODE_HOLES, NO_HOLES } from "./suite.js";
export type { CustodyMessage } from "./workload.js";
