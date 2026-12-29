import { type DstReport, runDst } from "../../run.js";
import { attestObligation, type DstAttestationV1, type ObligationRunOptions } from "../shared/attestation.js";
import { MODE_LEAKS, type PrivateFieldMode, privateFieldSuite } from "./suite.js";
import type { PrivateFieldMessage } from "./workload.js";

/** The id of the `private-field-non-interference` obligation on the caller-facing query service. */
export const PRIVATE_FIELD_OBLIGATION_ID = "af4901b950afea6afad2a2069fd5a1cffbcff4472d5f20dc4560402785153640";
export const PRIVATE_FIELD_KIND = "private-field-non-interference";

export interface PrivateFieldDstOptions extends ObligationRunOptions {
  readonly mode: PrivateFieldMode;
}

/** The kernel report of a run, for its full trace; `runPrivateFieldDst` wraps it as an attestation. */
export function runPrivateFieldReport(options: PrivateFieldDstOptions): DstReport<PrivateFieldMessage> {
  return runDst(privateFieldSuite({ mode: options.mode }), { seeds: { start: options.seed, count: options.count }, regressionSeeds: options.regressionSeeds });
}

/**
 * Runs the private-field non-interference obligation over `count` seeds from `seed` and answers a
 * `dst-attestation@1`. `vulnerable-post-filter` is expected to fail with a shrunk counterexample,
 * `caller-projection` to pass.
 */
export function runPrivateFieldDst(options: PrivateFieldDstOptions): DstAttestationV1 {
  return attestObligation(
    { obligationId: PRIVATE_FIELD_OBLIGATION_ID, kind: PRIVATE_FIELD_KIND, revision: "private-field-non-interference-dst@1" },
    runPrivateFieldReport(options),
    options,
    `${options.mode}`,
  );
}

export { type Cell, type Dataset, FIELDS, type Query, type QueryResponse } from "./model.js";
export { ALL_LEAKS, type LeakSurfaces, makeQueryService, NO_LEAKS, type QueryService } from "./service.js";
export { MODE_LEAKS, type PrivateFieldMode, type PrivateFieldSuiteOptions, privateFieldSuite } from "./suite.js";
export type { PrivateFieldMessage } from "./workload.js";
