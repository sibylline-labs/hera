import { describe, expect, it } from "vitest";
import { assertDstPassed, makeDstPlan, replayDstPlan, runDst } from "../src/testing/dst/index";
import {
  ERRAND_CRASH_RECOVERY_OBLIGATION_ID,
  errandCrashRecoveryObligationId,
  errandCrashRecoverySuite,
  NO_BUGS,
  runErrandCrashRecoveryDst,
  runErrandCrashRecoveryReport,
} from "../src/testing/dst/obligations/errand-crash-recovery/index";
import { sha256HexSync } from "../src/testing/dst/obligations/shared/sha256";
import type { DstPlan } from "../src/testing/dst/index";
import type { ErrandCrashRecoveryMessage } from "../src/testing/dst/obligations/errand-crash-recovery/model";

describe("errand-crash-recovery obligation", () => {
  // admits: algorithmic: the exit bar is 1000 clean seeds under every kernel fault; one non-idempotent replay shows within them
  it("passes 1000 of 1000 seeds on the hardened workflow and attests it", () => {
    const attestation = runErrandCrashRecoveryDst({ seed: 1, count: 1000, mode: "hardened-workflow", commitSha: "a".repeat(40) });
    expect(attestation.schema).toBe("dst-attestation@1");
    expect(attestation.results[0]).toMatchObject({
      kind: "errand-idempotent-crash-recovery",
      status: "pass",
      seedsRun: 1000,
      seedRange: { start: 1, count: 1000 },
      obligationId: sha256HexSync("errand-idempotent-crash-recovery\nfluid\nerrand-workflow"),
    });
    expect(ERRAND_CRASH_RECOVERY_OBLIGATION_ID).toBe(errandCrashRecoveryObligationId("fluid", "errand-workflow"));
  }, 120_000);

  // admits: algorithmic: a fuzzer blind to a replay bug passes a workflow that has it; each bug must fail, shrink and replay
  it.each([
    ["missing-reconcile-key-bug", ["no-double-charge", "converges-to-a-terminal-state"]],
    ["orphaned-hold-bug", ["converges-to-a-terminal-state"]],
  ] as const)("%s fails, shrinks and replays", (mode, invariants) => {
    const report = runErrandCrashRecoveryReport({ seed: 1, count: 1000, mode });
    const found = report.shrunkCounterexample;
    expect(report.status).toBe("fail");
    expect(invariants).toContain(found?.invariantViolated);
    expect(found?.reproCommand).toBe(`DST_SEED=${found?.seed} bun test --dst-seed=${found?.seed}`);
    expect(replayDstPlan(errandCrashRecoverySuite({ mode }), found!.plan).violation?.invariant).toBe(found?.invariantViolated);
    expect(() => assertDstPassed(report)).toThrow(/errand-crash-recovery/);
  });

  // admits: algorithmic: an invariant no planted bug can trip is dead code; this opens the refund hole in an otherwise hardened workflow
  it("a workflow with only unkeyedRefund fails on no-double-refund", () => {
    const suite = errandCrashRecoverySuite({ mode: "hardened-workflow", bugs: { ...NO_BUGS, unkeyedRefund: true } });
    expect(runDst(suite, { seeds: { start: 1, count: 1000 } }).shrunkCounterexample?.invariantViolated).toBe("no-double-refund");
  });

  // admits: algorithmic: the random crash point may miss a boundary; this kills one errand after every suspension of its run
  it("converges when killed after every suspension, with the merchant confirming or never", () => {
    const hardened = errandCrashRecoverySuite({ mode: "hardened-workflow" });
    const lateKey = errandCrashRecoverySuite({ mode: "hardened-workflow", bugs: { ...NO_BUGS, lateKey: true } });
    const plan = (afterYields: number, confirms: boolean): DstPlan<ErrandCrashRecoveryMessage> => ({
      seed: 1,
      steps: [
        { step: 0, actor: "customer", node: "main", retry: true, atMs: 0, message: { op: "start", errand: "e0", amount: 500, refused: false }, fault: { kind: "crash", afterYields, downMs: 5 } },
        ...(confirms ? [{ step: 1, actor: "merchant", node: "main", retry: true, atMs: 20, message: { op: "merchant-confirms" as const, errand: "e0" } }] : []),
      ],
    });
    let caught = 0;
    for (let afterYields = 0; afterYields <= 8; afterYields += 1) {
      for (const confirms of [true, false]) {
        expect(replayDstPlan(hardened, plan(afterYields, confirms)).violation).toBeUndefined();
        if (replayDstPlan(lateKey, plan(afterYields, confirms)).violation !== undefined) caught += 1;
      }
    }
    expect(caught).toBeGreaterThan(0);
    expect(makeDstPlan(hardened, 1).steps.length).toBeGreaterThan(0);
  });
});
