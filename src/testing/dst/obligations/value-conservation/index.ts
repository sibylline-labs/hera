import { type DstReport, runDst } from "../../run.js";
import { attestObligation, type DstAttestationV1, type ObligationRunOptions } from "../shared/attestation.js";
import { sha256HexSync } from "../shared/sha256.js";
import type { ValueConservationMessage, ValueConservationMode } from "./model.js";
import { valueConservationSuite } from "./suite.js";

export const VALUE_CONSERVATION_KIND = "value-conservation";
/** The service the obligation is discharged for, and the subject the ledger conserves. */
export const VALUE_CONSERVATION_SERVICE = "fluid";
export const VALUE_CONSERVATION_SUBJECT = "ledger";

/** `sha256hex('value-conservation\n' + service + '\n' + subject)`. */
export const valueConservationObligationId = (service: string, subject: string): string =>
  sha256HexSync(`${VALUE_CONSERVATION_KIND}\n${service}\n${subject}`);

export const VALUE_CONSERVATION_OBLIGATION_ID = valueConservationObligationId(VALUE_CONSERVATION_SERVICE, VALUE_CONSERVATION_SUBJECT);

export interface ValueConservationDstOptions extends ObligationRunOptions {
  readonly mode: ValueConservationMode;
}

/** The kernel report of a run, for its full trace; `runValueConservationDst` wraps it as an attestation. */
export function runValueConservationReport(options: ValueConservationDstOptions): DstReport<ValueConservationMessage> {
  return runDst(valueConservationSuite({ mode: options.mode }), { seeds: { start: options.seed, count: options.count }, regressionSeeds: options.regressionSeeds });
}

/**
 * Runs the value-conservation obligation over `count` seeds from `seed` and answers a `dst-attestation@1`.
 * `hardened-ledger` is expected to pass; each `*-bug` mode to fail with a shrunk counterexample.
 */
export function runValueConservationDst(options: ValueConservationDstOptions): DstAttestationV1 {
  return attestObligation(
    { obligationId: VALUE_CONSERVATION_OBLIGATION_ID, kind: VALUE_CONSERVATION_KIND, revision: "value-conservation-dst@1" },
    runValueConservationReport(options),
    options,
    options.mode,
  );
}

export { allocate } from "./allocate.js";
export { MODE_BUGS, NO_BUGS, type LedgerBugs, type ValueConservationMessage, type ValueConservationMode } from "./model.js";
export { type ValueConservationSuiteOptions, valueConservationSuite } from "./suite.js";
