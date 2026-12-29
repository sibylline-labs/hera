import { describe, expect, it } from "vitest";
import { assertDstPassed, replayDstPlan, runDst } from "../src/testing/dst/index";
import {
  ACTOR_TURN_FENCING_OBLIGATION_ID,
  actorTurnFencingObligationId,
  actorTurnFencingSuite,
  NO_BUGS,
  runActorTurnFencingDst,
  runActorTurnFencingReport,
} from "../src/testing/dst/obligations/actor-turn-fencing/index";
import { sha256HexSync } from "../src/testing/dst/obligations/shared/sha256";

describe("actor-turn-fencing obligation", () => {
  // admits: algorithmic: the exit bar is 1000 clean seeds under every kernel fault; one unfenced interleaving shows within them
  it("passes 1000 of 1000 seeds on the hardened actor and attests it", () => {
    const attestation = runActorTurnFencingDst({ seed: 1, count: 1000, mode: "hardened-fence", commitSha: "a".repeat(40) });
    expect(attestation.schema).toBe("dst-attestation@1");
    expect(attestation.results[0]).toMatchObject({
      kind: "envoy-actor-turn-fencing",
      status: "pass",
      seedsRun: 1000,
      seedRange: { start: 1, count: 1000 },
      obligationId: sha256HexSync("envoy-actor-turn-fencing\nenvoy\nactor-turn"),
    });
    expect(ACTOR_TURN_FENCING_OBLIGATION_ID).toBe(actorTurnFencingObligationId("envoy", "actor-turn"));
  }, 120_000);

  // admits: algorithmic: a fuzzer blind to input-gate re-entry passes an actor that has it; each bug must fail, shrink and replay
  it.each([
    ["input-gate-reentry-bug", ["at-most-one-mutation-per-intent", "no-stale-turn-reaches-rail"]],
    ["unkeyed-rail-bug", ["at-most-one-mutation-per-intent"]],
  ] as const)("%s fails, shrinks and replays", (mode, invariants) => {
    const report = runActorTurnFencingReport({ seed: 1, count: 1000, mode });
    const found = report.shrunkCounterexample;
    expect(report.status).toBe("fail");
    expect(invariants).toContain(found?.invariantViolated);
    expect(found?.minimalSteps.length).toBeLessThanOrEqual(3);
    expect(found?.reproCommand).toBe(`DST_SEED=${found?.seed} bun test --dst-seed=${found?.seed}`);
    expect(replayDstPlan(actorTurnFencingSuite({ mode }), found!.plan).violation?.invariant).toBe(found?.invariantViolated);
    expect(() => assertDstPassed(report)).toThrow(/actor-turn-fencing/);
  });

  // admits: algorithmic: each defence must be needed on its own, or the other hides a dead invariant
  it.each([
    ["noFence", ["no-stale-turn-reaches-rail"]],
    ["unkeyedRail", ["at-most-one-mutation-per-intent"]],
  ] as const)("an actor with only %s fails on %j", (bug, invariants) => {
    const suite = actorTurnFencingSuite({ mode: "hardened-fence", bugs: { ...NO_BUGS, [bug]: true } });
    expect(invariants).toContain(runDst(suite, { seeds: { start: 1, count: 1000 } }).shrunkCounterexample?.invariantViolated);
  });
});
