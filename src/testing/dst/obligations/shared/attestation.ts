import type { DstReport } from "../../run.js";
import type { DstMessage } from "../../types.js";
import { sha256HexSync } from "./sha256.js";

/** The obligation kinds this directory discharges, as the attestation contract names them. */
export type ObligationKind = "private-field-non-interference" | "custody-taint-and-injection-containment" | "value-conservation"
  | "envoy-actor-turn-fencing"
  | "errand-idempotent-crash-recovery"
  | "external-webhook-lifecycle"
  | "external-resource-lifecycle";

const UNKNOWN_COMMIT = "0".repeat(40);

/** `dst-attestation@1`: one result per obligation, emitted by a DST run for a commit. */
export interface DstAttestationV1 {
  readonly schema: "dst-attestation@1";
  readonly commitSha: string;
  readonly suiteHash: string;
  readonly results: ReadonlyArray<{
    readonly obligationId: string;
    readonly kind: ObligationKind;
    readonly status: "pass" | "fail";
    readonly seedsRun: number;
    readonly seedRange: { readonly start: number; readonly count: number };
    readonly regressionSeedsPassed: ReadonlyArray<number>;
    readonly durationMs: number;
    readonly shrunkCounterexample?: {
      readonly seed: number;
      readonly minimalSteps: ReadonlyArray<{ readonly step: number; readonly actor: string; readonly op: string; readonly fault?: string }>;
      readonly invariantViolated: string;
      readonly reproCommand: string;
    };
  }>;
}

/** What every obligation runner takes besides its own mode. */
export interface ObligationRunOptions {
  /** First seed. */
  readonly seed: number;
  /** Seeds to run. */
  readonly count: number;
  /** Seeds that failed before. They run first, and their passes fill `regressionSeedsPassed`. */
  readonly regressionSeeds?: ReadonlyArray<number> | undefined;
  /** The commit under test. Without it the attestation carries zeros, which no verifier accepts as fresh. */
  readonly commitSha?: string | undefined;
  /** sha256 of the suite sources that ran. Default: a hash of the suite's revision and parameters. */
  readonly suiteHash?: string | undefined;
}

export interface ObligationIdentity {
  readonly obligationId: string;
  readonly kind: ObligationKind;
  /** Bump when handlers, invariants or generators change: it feeds the default `suiteHash`. */
  readonly revision: string;
}

/** Wraps a kernel report as a `dst-attestation@1` with one result. `parameters` feed the default suite hash. */
export function attestObligation<M extends DstMessage>(
  identity: ObligationIdentity,
  report: DstReport<M>,
  options: ObligationRunOptions,
  parameters: string,
): DstAttestationV1 {
  const found = report.shrunkCounterexample;
  return {
    schema: "dst-attestation@1",
    commitSha: options.commitSha ?? UNKNOWN_COMMIT,
    suiteHash: options.suiteHash ?? sha256HexSync(`${identity.revision}|${parameters}`),
    results: [
      {
        obligationId: identity.obligationId,
        kind: identity.kind,
        status: report.status === "pass" ? "pass" : "fail",
        seedsRun: report.seedsRun,
        seedRange: { start: report.seedRange.start, count: report.seedRange.count },
        regressionSeedsPassed: [...report.regressionSeedsPassed],
        durationMs: Math.max(0, Math.round(report.durationMs)),
        ...(found === undefined
          ? {}
          : {
              shrunkCounterexample: {
                seed: found.seed,
                minimalSteps: found.minimalSteps.map((step) => ({ ...step })),
                invariantViolated: found.invariantViolated,
                reproCommand: found.reproCommand,
              },
            }),
      },
    ],
  };
}
