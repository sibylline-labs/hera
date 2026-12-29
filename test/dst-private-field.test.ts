import { describe, expect, it } from "vitest";
import { assertDstPassed, replayDstPlan, runDst } from "../src/testing/dst/index";
import {
  makeQueryService,
  NO_LEAKS,
  PRIVATE_FIELD_OBLIGATION_ID,
  privateFieldSuite,
  runPrivateFieldDst,
  runPrivateFieldReport,
} from "../src/testing/dst/obligations/private-field/index";

describe("private-field non-interference obligation", () => {
  // admits: algorithmic: a fixture that cannot leak makes the green run vacuous
  it("leaks on the vulnerable fixture within 20 seeds and shrinks to a load and one query", () => {
    const report = runPrivateFieldReport({ seed: 1, count: 20, mode: "vulnerable-post-filter" });
    const found = report.shrunkCounterexample;
    expect(report.status).toBe("fail");
    expect(found?.invariantViolated).toBe("response-independent-of-private-fields");
    expect(found?.minimalSteps.map(({ op }) => op)).toEqual(["load", "query"]);
    expect(found?.reproCommand).toBe(`DST_SEED=${found?.seed} bun test --dst-seed=${found?.seed}`);
    const suite = privateFieldSuite({ mode: "vulnerable-post-filter" });
    expect(replayDstPlan(suite, found!.plan).violation?.invariant).toBe("response-independent-of-private-fields");
    expect(() => assertDstPassed(report)).toThrow(/private fields alone/);
  });

  // admits: algorithmic: a fuzzer blind to one query surface passes a service that leaks only through it
  it.each(["join", "filter", "sort", "cursor"] as const)("catches a service that leaks through the %s alone", (surface) => {
    const service = makeQueryService({ ...NO_LEAKS, [surface]: true });
    const report = runDst(privateFieldSuite({ mode: "caller-projection", service }), { seeds: { start: 1, count: 250 } });
    expect(report.status).toBe("fail");
    expect(report.shrunkCounterexample?.minimalSteps.length).toBeLessThanOrEqual(3);
  });

  // admits: algorithmic: a private value that still reaches a response under a duplicate, a lost reply or a crash
  it("keeps every response independent of private fields over 1000 seeds on the hardened fixture", () => {
    const attestation = runPrivateFieldDst({ seed: 1, count: 1000, mode: "caller-projection" });
    expect(attestation).toMatchObject({ schema: "dst-attestation@1" });
    expect(attestation.results[0]).toMatchObject({
      obligationId: PRIVATE_FIELD_OBLIGATION_ID,
      kind: "private-field-non-interference",
      status: "pass",
      seedsRun: 1000,
      seedRange: { start: 1, count: 1000 },
    });
    expect(attestation.results[0]).not.toHaveProperty("shrunkCounterexample");
  });
});
