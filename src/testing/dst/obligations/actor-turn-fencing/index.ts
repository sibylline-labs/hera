import { type DstReport, runDst } from "../../run.js";
import { attestObligation, type DstAttestationV1, type ObligationRunOptions } from "../shared/attestation.js";
import { sha256HexSync } from "../shared/sha256.js";
import type { ActorTurnFencingMessage, ActorTurnFencingMode } from "./model.js";
import { actorTurnFencingSuite } from "./suite.js";

export const ACTOR_TURN_FENCING_KIND = "envoy-actor-turn-fencing";
/** The service the obligation is discharged for, and the subject whose turns are fenced. */
export const ACTOR_TURN_FENCING_SERVICE = "envoy";
export const ACTOR_TURN_FENCING_SUBJECT = "actor-turn";

/** `sha256hex('envoy-actor-turn-fencing\n' + service + '\n' + subject)`. */
export const actorTurnFencingObligationId = (service: string, subject: string): string =>
  sha256HexSync(`${ACTOR_TURN_FENCING_KIND}\n${service}\n${subject}`);

export const ACTOR_TURN_FENCING_OBLIGATION_ID = actorTurnFencingObligationId(ACTOR_TURN_FENCING_SERVICE, ACTOR_TURN_FENCING_SUBJECT);

export interface ActorTurnFencingDstOptions extends ObligationRunOptions {
  readonly mode: ActorTurnFencingMode;
}

/** The kernel report of a run, for its full trace; `runActorTurnFencingDst` wraps it as an attestation. */
export function runActorTurnFencingReport(options: ActorTurnFencingDstOptions): DstReport<ActorTurnFencingMessage> {
  return runDst(actorTurnFencingSuite({ mode: options.mode }), { seeds: { start: options.seed, count: options.count }, regressionSeeds: options.regressionSeeds });
}

/**
 * Runs the actor turn-fencing obligation over `count` seeds from `seed` and answers a `dst-attestation@1`.
 * `hardened-fence` is expected to pass; each `*-bug` mode to fail with a shrunk counterexample.
 */
export function runActorTurnFencingDst(options: ActorTurnFencingDstOptions): DstAttestationV1 {
  return attestObligation(
    { obligationId: ACTOR_TURN_FENCING_OBLIGATION_ID, kind: ACTOR_TURN_FENCING_KIND, revision: "actor-turn-fencing-dst@1" },
    runActorTurnFencingReport(options),
    options,
    options.mode,
  );
}

export { MODE_BUGS, NO_BUGS, type ActorTurnFencingMessage, type ActorTurnFencingMode, type FencingBugs } from "./model.js";
export { type ActorTurnFencingSuiteOptions, actorTurnFencingSuite } from "./suite.js";
