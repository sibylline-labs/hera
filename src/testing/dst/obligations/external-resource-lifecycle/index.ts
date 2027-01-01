import { type DstReport, runDst } from "../../run.js";
import { attestObligation, type DstAttestationV1, type ObligationRunOptions } from "../shared/attestation.js";
import { sha256HexSync } from "../shared/sha256.js";
import type { ExternalResourceLifecycleMessage, ExternalResourceLifecycleMode } from "./model.js";
import { externalResourceLifecycleSuite } from "./suite.js";

export const EXTERNAL_RESOURCE_LIFECYCLE_KIND = "external-resource-lifecycle";
export const EXTERNAL_RESOURCE_LIFECYCLE_SERVICE = "durable-object";
export const EXTERNAL_RESOURCE_LIFECYCLE_SUBJECT = "external-resource";

export const externalResourceLifecycleObligationId = (service: string, subject: string): string =>
  sha256HexSync(`${EXTERNAL_RESOURCE_LIFECYCLE_KIND}\n${service}\n${subject}`);

export const EXTERNAL_RESOURCE_LIFECYCLE_OBLIGATION_ID = externalResourceLifecycleObligationId(
  EXTERNAL_RESOURCE_LIFECYCLE_SERVICE,
  EXTERNAL_RESOURCE_LIFECYCLE_SUBJECT
);

export interface ExternalResourceLifecycleDstOptions extends ObligationRunOptions {
  readonly mode: ExternalResourceLifecycleMode;
}

export function runExternalResourceLifecycleReport(
  options: ExternalResourceLifecycleDstOptions
): DstReport<ExternalResourceLifecycleMessage> {
  return runDst(externalResourceLifecycleSuite({ mode: options.mode }), {
    seeds: { start: options.seed, count: options.count },
    regressionSeeds: options.regressionSeeds,
  });
}

export function runExternalResourceLifecycleDst(options: ExternalResourceLifecycleDstOptions): DstAttestationV1 {
  return attestObligation(
    {
      obligationId: EXTERNAL_RESOURCE_LIFECYCLE_OBLIGATION_ID,
      kind: EXTERNAL_RESOURCE_LIFECYCLE_KIND,
      revision: "external-resource-lifecycle-dst@1",
    },
    runExternalResourceLifecycleReport(options),
    options,
    options.mode
  );
}

export { type ResourceFenceAdapter } from "./handler.js";
export {
  ATTEMPT_TIMEOUT_MS,
  FENCE_LEASE_MS,
  NO_RESOURCE_BUGS,
  RESOURCE_MODE_BUGS,
  type ExternalResourceLifecycleMessage,
  type ExternalResourceLifecycleMode,
  type ResourceLifecycleBugs,
} from "./model.js";
export { externalResourceLifecycleSuite, type ExternalResourceLifecycleSuiteOptions } from "./suite.js";
