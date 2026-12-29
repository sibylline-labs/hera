import { describe, expect, it } from "vitest";
import { assertDstPassed, replayDstPlan, runDst } from "../src/testing/dst/index";
import { sha256HexSync } from "../src/testing/dst/obligations/shared/sha256";
import {
  NO_BUGS,
  runValueConservationDst,
  runValueConservationReport,
  VALUE_CONSERVATION_OBLIGATION_ID,
  valueConservationObligationId,
  valueConservationSuite,
} from "../src/testing/dst/obligations/value-conservation/index";
import { allocate } from "../src/testing/dst/obligations/value-conservation/allocate";

describe("value-conservation obligation", () => {
  // admits: algorithmic: the exit bar is 1000 clean seeds under every kernel fault and every twin fault; one wrong dedupe shows within them
  it("passes 1000 of 1000 seeds on the hardened ledger and attests it", () => {
    const attestation = runValueConservationDst({ seed: 1, count: 1000, mode: "hardened-ledger", commitSha: "a".repeat(40) });
    expect(attestation.schema).toBe("dst-attestation@1");
    expect(attestation.results).toHaveLength(1);
    expect(attestation.results[0]).toMatchObject({
      kind: "value-conservation",
      status: "pass",
      seedsRun: 1000,
      seedRange: { start: 1, count: 1000 },
      obligationId: sha256HexSync("value-conservation\nfluid\nledger"),
    });
    expect(VALUE_CONSERVATION_OBLIGATION_ID).toBe(valueConservationObligationId("fluid", "ledger"));
  }, 120_000);

  // admits: algorithmic: a fuzzer blind to one bug class passes a ledger that has it; each must fail, shrink and replay
  it.each([
    ["rounding-bug", "entries-balance"],
    ["double-release-bug", "no-negative-balance"],
    ["missing-reconcile-key-bug", "no-negative-balance"],
  ] as const)("%s fails, shrinks to one step and replays", (mode, invariant) => {
    const report = runValueConservationReport({ seed: 1, count: 1000, mode });
    const found = report.shrunkCounterexample;
    expect(report.status).toBe("fail");
    expect(found?.invariantViolated).toBe(invariant);
    expect(found?.minimalSteps).toHaveLength(1);
    expect(found?.reproCommand).toBe(`DST_SEED=${found?.seed} bun test --dst-seed=${found?.seed}`);
    expect(replayDstPlan(valueConservationSuite({ mode }), found!.plan).violation?.invariant).toBe(invariant);
    expect(() => assertDstPassed(report)).toThrow(/value-conservation/);
  });

  // admits: algorithmic: an invariant no planted bug can trip is dead code; each of these opens one hole in an otherwise hardened ledger
  it.each([
    ["clearingKeyedByEvent", ["no-negative-balance", "no-phantom-money"]],
    ["unkeyedTransfer", ["no-phantom-money"]],
    ["keepsTimedOutHolds", ["no-orphaned-holds", "no-hold-past-ttl"]],
  ] as const)("a ledger with only %s fails on %j", (bug, invariants) => {
    const suite = valueConservationSuite({ mode: "hardened-ledger", bugs: { ...NO_BUGS, [bug]: true } });
    const found = runDst(suite, { seeds: { start: 1, count: 1000 } }).shrunkCounterexample;
    expect(invariants).toContain(found?.invariantViolated);
  });

  // admits: algorithmic: shares that do not add up are the whole rounding bug; the exact split must hold for any total and weights
  it("splits a capture into shares that add up to it, with the units left over to the largest remainders", () => {
    expect(allocate(100, [1, 1, 1], false)).toEqual([34, 33, 33]);
    expect(allocate(3, [1, 1], false)).toEqual([2, 1]);
    expect(allocate(100, [1, 1, 1], true)).toEqual([33, 33, 33]);
    for (let total = 0; total < 200; total += 7) expect(allocate(total, [333, 1299, 5], false).reduce((a, b) => a + b, 0)).toBe(total);
  });
});
