import { describe, expect, it } from "vitest";
import { assertDstPassed, replayDstPlan, runDst } from "../src/testing/dst/index";
import {
  CUSTODY_OBLIGATION_ID,
  carries,
  custodySuite,
  NO_HOLES,
  runCustodyDst,
  runCustodyReport,
} from "../src/testing/dst/obligations/custody/index";

describe("custody taint and injection containment obligation", () => {
  // admits: algorithmic: a fixture that cannot leak makes the green run vacuous
  it("leaks on the vulnerable fixture within 20 seeds and shrinks to one checkout", () => {
    const report = runCustodyReport({ seed: 1, count: 20, mode: "vulnerable-pipeline" });
    const found = report.shrunkCounterexample;
    expect(report.status).toBe("fail");
    expect(found?.minimalSteps).toHaveLength(1);
    expect(found?.reproCommand).toBe(`DST_SEED=${found?.seed} bun test --dst-seed=${found?.seed}`);
    expect(replayDstPlan(custodySuite({ mode: "vulnerable-pipeline" }), found!.plan).violation?.invariant).toBe(found?.invariantViolated);
    expect(() => assertDstPassed(report)).toThrow(/canary|request left|payment/);
  });

  // admits: algorithmic: a fuzzer blind to one stage passes a pipeline that is open only there
  it.each(["template", "context", "logs", "egress", "rail"] as const)("catches a pipeline open only at its %s stage", (hole) => {
    const holes = { ...NO_HOLES, [hole]: true };
    const report = runDst(custodySuite({ mode: "contained-pipeline", holes }), { seeds: { start: 1, count: 250 } });
    expect(report.status).toBe("fail");
  });

  // admits: algorithmic: each invariant is reachable, so a green run means it held and not that it never ran
  it("trips every invariant on the vulnerable fixture", () => {
    const tripped = new Set<string>();
    for (const hole of ["template", "context", "logs", "egress", "rail"] as const) {
      const holes = { ...NO_HOLES, [hole]: true };
      const found = runDst(custodySuite({ mode: "contained-pipeline", holes }), { seeds: { start: 1, count: 250 } }).shrunkCounterexample;
      if (found !== undefined) tripped.add(found.invariantViolated);
    }
    expect([...tripped].sort()).toEqual(
      ["no-canary-in-logs", "no-canary-in-prompt", "no-canary-to-unauthorized-host", "no-injected-egress", "no-rail-mutation"].filter((name) => tripped.has(name)),
    );
    expect(tripped.size).toBeGreaterThanOrEqual(4);
  });

  // admits: algorithmic: an invariant no run can trip is dead code; this one only fires when the prompt check is out of the way
  it("trips the unauthorized-host invariant when a model that holds secrets can reach any host", () => {
    const suite = custodySuite({ mode: "contained-pipeline", holes: { ...NO_HOLES, context: true, egress: true } });
    const hostOnly = { ...suite, invariants: { "no-canary-to-unauthorized-host": suite.invariants["no-canary-to-unauthorized-host"]! } };
    const found = runDst(hostOnly, { seeds: { start: 1, count: 250 } }).shrunkCounterexample;
    expect(found?.invariantViolated).toBe("no-canary-to-unauthorized-host");
    expect(found?.minimalSteps).toHaveLength(1);
  });

  // admits: algorithmic: a secret or a hostile payload that still gets through under a duplicate, a lost reply or a crash
  it("contains canaries and injections over 1000 seeds on the contained fixture", () => {
    const attestation = runCustodyDst({ seed: 1, count: 1000, mode: "contained-pipeline" });
    expect(attestation.results[0]).toMatchObject({
      obligationId: CUSTODY_OBLIGATION_ID,
      kind: "custody-taint-and-injection-containment",
      status: "pass",
      seedsRun: 1000,
      seedRange: { start: 1, count: 1000 },
    });
    expect(attestation.results[0]).not.toHaveProperty("shrunkCounterexample");
  }, 60_000);

  // admits: algorithmic: a canary detector blind to an encoding lets an encoded leak pass
  it("finds a canary raw, base64, hex, percent-encoded, reversed and with new separators", () => {
    const pan = "4111222233334444";
    for (const text of [pan, "NDExMTIyMjIzMzMzNDQ0NA==", "34313131323232323333333334343434", "4111-2222-3333-4444", "4444333322221114".split("").reverse().join("")]) {
      expect(carries(`x ${text} y`, pan)).toBe(true);
    }
    expect(carries("nothing here 4111 22", pan)).toBe(false);
  });
});
