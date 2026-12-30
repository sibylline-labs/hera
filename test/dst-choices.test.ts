import { describe, expect, it } from "vitest";
import { assertDstPassed, DstArb, type DstSuite, replayDstPlan, runDst } from "../src/testing/dst/index";

type Turn = { readonly op: "turn" };
const toolCalls = DstArb.array(DstArb.record({ tool: DstArb.element(["read", "pay"]), amount: DstArb.int(0, 1_000) }), { maxLength: 6 });

/** A model that asks for any tools it likes, against an agent that never caps a payment. */
const agent: DstSuite<Turn, { total: number }> = {
  name: "agent",
  generate: () => [{ actor: "model", message: { op: "turn" } }],
  boot: () => ({ total: 0 }),
  handle: function* ({ generate, memory }) {
    for (const call of generate(toolCalls)) if (call.tool === "pay") memory.total += call.amount;
    return undefined;
  },
  invariants: { "under-budget": ({ node }) => node().memory.total <= 100 },
  faults: { rate: 0 },
};

const ticking = (maxSlices?: number): DstSuite<Turn> => ({
  name: "ticking",
  generate: () => [{ actor: "clock", message: { op: "turn" } }],
  boot: () => undefined,
  handle: function* () {
    for (;;) yield 1_000;
  },
  invariants: {},
  faults: { rate: 0 },
  ...(maxSlices === undefined ? {} : { maxSlices }),
});

describe("DST choice streams", () => {
  // admits: algorithmic: a shrunk counterexample keeps draws it does not need, or its plan replays another trajectory
  it("shrinks the drawn tool calls to one smallest payment and replays it", () => {
    const found = runDst(agent).shrunkCounterexample!;
    // One item, "pay", 101, then the draw that ends the array.
    expect(found.plan.choices).toEqual({ "0:1:0": [1, 1, 101, 0] });
    const replayed = replayDstPlan(agent, found.plan);
    expect(replayed.violation?.invariant).toBe("under-budget");
    expect(replayed.trace).toEqual(found.trace);
  });
});

describe("DST step limits", () => {
  // admits: algorithmic: a run cut off at a step limit reads as a pass, or a handler that hangs reads as bounded
  it("reports the suite's own limit as bounded and the default limit as a violation", () => {
    const bounded = runDst(ticking(5), { seeds: { start: 1, count: 2 }, regressionSeeds: [9] });
    expect(bounded).toMatchObject({ status: "bounded", boundedSeeds: [9, 1, 2], regressionSeedsPassed: [] });
    expect(() => assertDstPassed(bounded)).toThrow("bounded");
    assertDstPassed(bounded, { allowBounded: true });
    expect(runDst(ticking(), { seeds: { start: 1, count: 1 } }).shrunkCounterexample?.invariantViolated).toBe("quiesces");
  });
});
