import { type DstReport, runDst } from "../../run.js";
import { attestObligation, type DstAttestationV1, type ObligationRunOptions } from "../shared/attestation.js";
import { sha256HexSync } from "../shared/sha256.js";
import type { ExternalWebhookLifecycleMessage, ExternalWebhookLifecycleMode } from "./model.js";
import { externalWebhookLifecycleSuite } from "./suite.js";

export const EXTERNAL_WEBHOOK_LIFECYCLE_KIND = "external-webhook-lifecycle";
/** The service the obligation is discharged for, and the subject whose lifecycle is checked. */
export const EXTERNAL_WEBHOOK_LIFECYCLE_SERVICE = "durable-object";
export const EXTERNAL_WEBHOOK_LIFECYCLE_SUBJECT = "external-entity";

/** `sha256hex('external-webhook-lifecycle\n' + service + '\n' + subject)`. */
export const externalWebhookLifecycleObligationId = (service: string, subject: string): string =>
  sha256HexSync(`${EXTERNAL_WEBHOOK_LIFECYCLE_KIND}\n${service}\n${subject}`);

export const EXTERNAL_WEBHOOK_LIFECYCLE_OBLIGATION_ID = externalWebhookLifecycleObligationId(
  EXTERNAL_WEBHOOK_LIFECYCLE_SERVICE,
  EXTERNAL_WEBHOOK_LIFECYCLE_SUBJECT,
);

export interface ExternalWebhookLifecycleDstOptions extends ObligationRunOptions {
  readonly mode: ExternalWebhookLifecycleMode;
}

/** The kernel report of a run, for its full trace; `runExternalWebhookLifecycleDst` wraps it as an attestation. */
export function runExternalWebhookLifecycleReport(options: ExternalWebhookLifecycleDstOptions): DstReport<ExternalWebhookLifecycleMessage> {
  return runDst(externalWebhookLifecycleSuite({ mode: options.mode }), {
    seeds: { start: options.seed, count: options.count },
    regressionSeeds: options.regressionSeeds,
  });
}

/**
 * Runs the external-webhook lifecycle obligation over `count` seeds from `seed` and answers a
 * `dst-attestation@1`. `hardened-lifecycle` is expected to pass; each other mode to fail with a shrunk
 * counterexample.
 */
export function runExternalWebhookLifecycleDst(options: ExternalWebhookLifecycleDstOptions): DstAttestationV1 {
  return attestObligation(
    {
      obligationId: EXTERNAL_WEBHOOK_LIFECYCLE_OBLIGATION_ID,
      kind: EXTERNAL_WEBHOOK_LIFECYCLE_KIND,
      revision: "external-webhook-lifecycle-dst@1",
    },
    runExternalWebhookLifecycleReport(options),
    options,
    options.mode,
  );
}

export { ENTITY_LIFECYCLE, type EntityRow, type EntityState, type LifecycleFunnel, type LifecycleMove } from "./lifecycle.js";
export { MODE_BUGS, NO_BUGS, type ExternalWebhookLifecycleMessage, type ExternalWebhookLifecycleMode, type LifecycleBugs } from "./model.js";
export { type ExternalWebhookLifecycleSuiteOptions, externalWebhookLifecycleSuite } from "./suite.js";
