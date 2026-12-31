import { describe, expect, it } from "vitest";
import { assertDstPassed, replayDstPlan, runDst } from "../src/testing/dst/index";
import {
  EXTERNAL_WEBHOOK_LIFECYCLE_OBLIGATION_ID,
  externalWebhookLifecycleObligationId,
  externalWebhookLifecycleSuite,
  runExternalWebhookLifecycleDst,
  runExternalWebhookLifecycleReport,
} from "../src/testing/dst/obligations/external-webhook-lifecycle/index";
import { sha256HexSync } from "../src/testing/dst/obligations/shared/sha256";
import { makeStateMachineFunnel } from "./fixtures/dst-state-machine-funnel";

describe("external-webhook-lifecycle obligation", () => {
  // admits: algorithmic: one unfenced interleaving of filing, closing and webhooks shows only across many seeds
  it("passes 1000 of 1000 seeds on the hardened object and attests it", () => {
    const attestation = runExternalWebhookLifecycleDst({ seed: 1, count: 1000, mode: "hardened-lifecycle", commitSha: "a".repeat(40) });
    expect(attestation.results[0]).toMatchObject({
      kind: "external-webhook-lifecycle",
      status: "pass",
      seedsRun: 1000,
      obligationId: sha256HexSync("external-webhook-lifecycle\ndurable-object\nexternal-entity"),
    });
    expect(EXTERNAL_WEBHOOK_LIFECYCLE_OBLIGATION_ID).toBe(externalWebhookLifecycleObligationId("durable-object", "external-entity"));
  }, 120_000);

  // admits: algorithmic: a fuzzer blind to a defect reports the broken object green; each must fail on its own invariant, shrink and replay
  it.each([
    ["dual-clock-watermark", "watermark-is-external"],
    ["cross-invocation-adopt", "no-filing-after-leaving-open"],
    ["stale-echo-reopen", "settled-stays-settled"],
    ["first-page-shadow", "no-mint-past-an-open-entity"],
    ["stuck-run", "runs-converge"],
    ["stale-run-release", "a-run-keeps-its-entity"],
    ["stale-run-close", "only-the-holder-closes"],
    ["failed-run-settles", "settles-only-when-closed-outside"],
    ["early-item-check", "each-item-filed-once"],
  ] as const)("%s fails on %s, shrinks and replays", (mode, invariant) => {
    const report = runExternalWebhookLifecycleReport({ seed: 1, count: 500, mode });
    const found = report.shrunkCounterexample;
    expect(found?.invariantViolated).toBe(invariant);
    expect(found?.minimalSteps.length).toBeLessThanOrEqual(5);
    expect(replayDstPlan(externalWebhookLifecycleSuite({ mode }), found!.plan).violation?.invariant).toBe(invariant);
    expect(() => assertDstPassed(report)).toThrow(/external-webhook-lifecycle/);
  });

  // admits: algorithmic: `watermark-is-external` fails the moment the clock is mixed in; without it the defect must still cost something, or the rule only restates itself
  it("a watermark off the object's clock loses a change made outside", () => {
    const suite = { ...externalWebhookLifecycleSuite({ mode: "dual-clock-watermark" }), invariants: {} };
    const failures = Array.from({ length: 100 }, (_, index) => runDst(suite, { seeds: { start: index + 1, count: 1 } }).shrunkCounterexample).filter((found) => found !== undefined);
    expect(new Set(failures.map(({ invariantViolated }) => invariantViolated))).toEqual(new Set(["mirror-converges"]));
    expect(failures.some(({ detail }) => /is completed at \d+ outside and the object believes open at/.test(detail))).toBe(true);
  });

  // admits: integration: the suite's declaration and its pure compare-and-set can drift from `HeraStateMachine.define`, and no type says so
  it("holds with its lifecycle on the real HeraStateMachine in a Durable Object's SQLite", () => {
    const { storage, funnel } = makeStateMachineFunnel();
    const over = (mode: "hardened-lifecycle" | "cross-invocation-adopt") => runDst(externalWebhookLifecycleSuite({ mode, storage, funnel }), { seeds: { start: 1, count: 60 } });
    assertDstPassed(over("hardened-lifecycle"));
    expect(over("cross-invocation-adopt").shrunkCounterexample?.invariantViolated).toBe("no-filing-after-leaving-open");
  }, 60_000);
});
