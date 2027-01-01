import type { DstRandom } from "../../prng.js";
import type { DstCommand } from "../../types.js";
import { ATTEMPT_TIMEOUT_MS, type ExternalResourceLifecycleMessage, type StallKind } from "./model.js";

/**
 * Generates interleaved provisioning attempts (including wire stalls past timeout followed by a
 * clean retry inside the drain window), concurrent cancels/purges (both cold and warm), and final
 * settlement passes over 1 to 2 runs.
 */
export function externalResourceLifecycleWorkload(
  random: DstRandom
): ReadonlyArray<DstCommand<ExternalResourceLifecycleMessage>> {
  const commands: Array<DstCommand<ExternalResourceLifecycleMessage>> = [];
  const runCount = random.int(1, 2);
  const runIds = Array.from({ length: runCount }, (_, i) => `r${i}`);

  for (const runId of runIds) {
    const stall: StallKind = random.pick(["none", "compute", "grant"] as const);
    commands.push({
      actor: "alarm-0",
      message: {
        op: "step",
        runId,
        startDelayMs: random.int(0, 5),
        stallKind: stall,
        lookupMissing: false,
        lookupUnavailable: false,
      },
    });
    const followUp = random.pick(["missing", "unavailable", "clean"] as const);
    const retryAfterTimeout = random.int(0, 1) === 1;
    commands.push({
      actor: "alarm-1",
      message: {
        op: "step",
        runId,
        startDelayMs: retryAfterTimeout ? ATTEMPT_TIMEOUT_MS + random.int(5, 12) : random.int(0, 10),
        stallKind: "none",
        lookupMissing: followUp === "missing",
        lookupUnavailable: followUp === "unavailable",
      },
    });
    const interrupt = random.pick(["cancel", "purge"] as const);
    const interruptDelay = random.pick([0, random.int(4, 16), ATTEMPT_TIMEOUT_MS + random.int(10, 18)] as const);
    commands.push({ actor: interrupt, message: { op: interrupt, runId, startDelayMs: interruptDelay } });
  }

  for (let i = commands.length - 1; i > 0; i -= 1) {
    const j = random.int(0, i);
    [commands[i], commands[j]] = [commands[j]!, commands[i]!];
  }

  // Final settle drives every run past any open drain fence so convergence and leak checks see the steady state.
  for (const runId of runIds) {
    commands.push({ actor: "reconciler", message: { op: "settle", runId, startDelayMs: ATTEMPT_TIMEOUT_MS + 25 } });
  }
  return commands;
}
