import { type DstReport, runDst } from "../../run.js";
import { attestObligation, type DstAttestationV1, type ObligationRunOptions } from "../shared/attestation.js";
import { sha256HexSync } from "../shared/sha256.js";
import type { ErrandCrashRecoveryMessage, ErrandCrashRecoveryMode } from "./model.js";
import { errandCrashRecoverySuite } from "./suite.js";

export const ERRAND_CRASH_RECOVERY_KIND = "errand-idempotent-crash-recovery";
/** The service the obligation is discharged for, and the subject whose workflow is replayed. */
export const ERRAND_CRASH_RECOVERY_SERVICE = "fluid";
export const ERRAND_CRASH_RECOVERY_SUBJECT = "errand-workflow";

/** `sha256hex('errand-idempotent-crash-recovery\n' + service + '\n' + subject)`. */
export const errandCrashRecoveryObligationId = (service: string, subject: string): string =>
  sha256HexSync(`${ERRAND_CRASH_RECOVERY_KIND}\n${service}\n${subject}`);

export const ERRAND_CRASH_RECOVERY_OBLIGATION_ID = errandCrashRecoveryObligationId(ERRAND_CRASH_RECOVERY_SERVICE, ERRAND_CRASH_RECOVERY_SUBJECT);

export interface ErrandCrashRecoveryDstOptions extends ObligationRunOptions {
  readonly mode: ErrandCrashRecoveryMode;
}

/** The kernel report of a run, for its full trace; `runErrandCrashRecoveryDst` wraps it as an attestation. */
export function runErrandCrashRecoveryReport(options: ErrandCrashRecoveryDstOptions): DstReport<ErrandCrashRecoveryMessage> {
  return runDst(errandCrashRecoverySuite({ mode: options.mode }), { seeds: { start: options.seed, count: options.count }, regressionSeeds: options.regressionSeeds });
}

/**
 * Runs the errand crash-recovery obligation over `count` seeds from `seed` and answers a `dst-attestation@1`.
 * `hardened-workflow` is expected to pass; each `*-bug` mode to fail with a shrunk counterexample.
 */
export function runErrandCrashRecoveryDst(options: ErrandCrashRecoveryDstOptions): DstAttestationV1 {
  return attestObligation(
    { obligationId: ERRAND_CRASH_RECOVERY_OBLIGATION_ID, kind: ERRAND_CRASH_RECOVERY_KIND, revision: "errand-crash-recovery-dst@1" },
    runErrandCrashRecoveryReport(options),
    options,
    options.mode,
  );
}

export { MODE_BUGS, NO_BUGS, type ErrandBugs, type ErrandCrashRecoveryMessage, type ErrandCrashRecoveryMode } from "./model.js";
export { type ErrandCrashRecoverySuiteOptions, errandCrashRecoverySuite } from "./suite.js";
