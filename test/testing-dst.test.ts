import * as Effect from "effect/Effect";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  assertDstPassed,
  type DoStorage,
  type DstFault,
  type DstPlan,
  type DstSuite,
  dstAwait,
  makeDstPlan,
  makeDstRandom,
  makeMemoryDoStorage,
  makeSqlDoStorage,
  readPinnedDstSeed,
  replayDstPlan,
  runDst,
  runDstAsync,
} from "../src/testing/dst/index";
import { shrinkDstPlan } from "../src/testing/dst/shrink";
import { makeTestDurableObjectState } from "../src/testing/durable-object/index";
import { runTest, setClockSync } from "../src/testing/runner/index";
import { type Spend, spendSuite } from "./fixtures/dst-spend-suite";

afterEach(() => vi.unstubAllEnvs());

const failure = <T>(value: T | undefined): T => {
  if (value === undefined) throw new Error("expected a counterexample");
  return value;
};

describe("seeded runs", () => {
  // admits: algorithmic: PRNG state or iteration order leaking from one run into the next
  it("gives the same plan, trace and counterexample for a seed, whatever ran before it", () => {
    const suite = spendSuite(false);
    const first = runDst(suite);
    const { seed, plan, trace } = failure(first.shrunkCounterexample);
    runDst(spendSuite(true), { seeds: { start: 900, count: 20 } });
    const again = runDst(suite, { seeds: { start: seed, count: 1 } });
    expect(JSON.stringify(again.shrunkCounterexample)).toBe(JSON.stringify(first.shrunkCounterexample));
    expect(JSON.stringify(makeDstPlan(suite, seed))).toBe(JSON.stringify(makeDstPlan(suite, seed)));
    expect(JSON.stringify(makeDstPlan(suite, seed + 1))).not.toBe(JSON.stringify(makeDstPlan(suite, seed)));
    expect(replayDstPlan(suite, plan).trace).toEqual(trace);
  });

  // admits: algorithmic: a shrinker that stops early, or drifts to a different failure
  it("shrinks a 40-step overspend to steps and faults that are all needed", () => {
    const suite = spendSuite(false);
    for (let start = 1; start <= 30; start += 1) {
      const found = runDst(suite, { seeds: { start, count: 1 } }).shrunkCounterexample;
      if (found === undefined) continue;
      expect(makeDstPlan(suite, start).steps).toHaveLength(40);
      expect(found.minimalSteps.length).toBeLessThanOrEqual(6);
      expect(replayDstPlan(suite, found.plan).violation?.invariant).toBe("no-overspend");
      for (const dropped of found.plan.steps) {
        const steps = found.plan.steps.filter((step) => step !== dropped);
        expect(replayDstPlan(suite, { ...found.plan, steps }).violation).toBeUndefined();
        if (dropped.fault === undefined) continue;
        const calm = found.plan.steps.map((step) => (step === dropped ? { ...step, fault: undefined } : step));
        expect(replayDstPlan(suite, { ...found.plan, steps: calm }).violation).toBeUndefined();
      }
    }
    expect(runDst(suite, { seeds: { start: 1, count: 20 } }).status).toBe("fail");
  });

  // admits: algorithmic: a pass that ends before every single step was retried, which real suites rarely expose
  it("ends 1-minimal even when dropping one step makes another droppable", () => {
    for (let seed = 0; seed < 200; seed += 1) {
      const steps = Array.from({ length: 7 }, (_, step) => ({ step, actor: "a", node: "main", message: { op: "x" }, retry: true, atMs: step }));
      const key = (plan: DstPlan<{ op: string }>) => plan.steps.reduce((bits, { step }) => bits + 2 ** step, 0);
      const fails = (plan: DstPlan<{ op: string }>) => plan.steps.length === 7 || makeDstRandom(seed, key(plan)).chance(0.4);
      const result = shrinkDstPlan({ seed, steps }, function* (plan) { return fails(plan); }).next();
      if (result.done !== true) throw new Error("the shrinker waited on something");
      const { value } = result;
      expect(fails(value)).toBe(true);
      expect(value.steps.filter((dropped) => fails({ seed, steps: value.steps.filter((step) => step !== dropped) }))).toEqual([]);
    }
  });

  // admits: algorithmic: a shrinker that keeps any failure and reports a different bug from the one found
  it("keeps the invariant that failed while it shrinks", () => {
    const base = spendSuite(false);
    const suite: typeof base = {
      ...base,
      invariants: {
        ...base.invariants,
        "step-zero-first": (world) => world.replies.length === 0 || world.node().storage.get("charge:0") !== undefined,
      },
    };
    const found = Array.from({ length: 40 }, (_, start) => runDst(suite, { seeds: { start, count: 1 } }).shrunkCounterexample).filter(
      (one) => one?.invariantViolated === "no-overspend",
    );
    expect(found.length).toBeGreaterThan(5);
    for (const one of found) expect(replayDstPlan(suite, one!.plan).violation?.invariant).toBe("no-overspend");
  });

  // admits: algorithmic: streams that collapse into one, so every step gets the same latencies and faults
  it("gives each seed and step its own draws, and sends a reordered step past the next one", () => {
    const draws = new Set(Array.from({ length: 2_000 }, (_, i) => makeDstRandom(Math.floor(i / 40), i % 40).next()));
    expect(draws.size).toBeGreaterThan(1_990);
    const { steps } = makeDstPlan({ ...spendSuite(true), faults: { kinds: ["reorder"], rate: 1 } }, 1);
    for (const [index, { atMs, fault }] of steps.slice(0, -1).entries()) {
      expect(fault?.kind === "reorder" && atMs + fault.delayMs).toBeGreaterThan(steps[index + 1]!.atMs);
    }
  });

  // admits: algorithmic: the held spend is the control: a scheduler that breaks atomic slices fails it
  it("passes the held spend on every seed and reports what ran", () => {
    const report = runDst(spendSuite(true), { regressionSeeds: [7, 4207] });
    expect(report).toMatchObject({ status: "pass", seedsRun: 250, seedRange: { start: 1, count: 250 }, regressionSeedsPassed: [7, 4207] });
    expect(() => assertDstPassed(report)).not.toThrow();
  });
});

interface Note {
  readonly op: "note";
  readonly id: number;
}

/** Logs what each delivery saw. Memory counts deliveries since boot; storage counts them for good. */
function probe(fault: DstFault | undefined, retry = true, gapMs = 40) {
  const seen: Array<{ id: number; attempt: number; now: number; kept: number; remembered: number }> = [];
  const suite: DstSuite<Note, { count: number }, number> = {
    name: "probe",
    generate: () => [{ actor: "a", message: { op: "note", id: 0 } }],
    boot: () => ({ count: 0 }),
    *handle({ storage, memory, attempt, now }, { id }) {
      const kept = (storage.get<number>("kept") ?? 0) + 1;
      storage.put("kept", kept);
      memory.count += 1;
      seen.push({ id, attempt, now: now(), kept, remembered: memory.count });
      yield;
      return kept;
    },
    invariants: {},
    // Fails on purpose: its detail carries how each delivery ended.
    settled: { ended: ({ replies }) => replies.map((reply) => reply.status).join() },
  };
  const plan: DstPlan<Note> = {
    seed: 1,
    steps: [0, 1].map((id) => ({ step: id, actor: "a", node: "main", message: { op: "note", id }, retry, atMs: id * gapMs, ...(id === 0 ? { fault } : {}) })),
  };
  const run = replayDstPlan(suite, plan);
  return { seen, statuses: run.violation?.detail, kinds: run.trace.map((event) => event.kind) };
}

describe("faults", () => {
  // admits: algorithmic: a crash that keeps memory or loses durable writes, a lost reply that skips the write
  it("does to a delivery what each kind says", () => {
    const calm = probe(undefined);
    expect(calm.seen.map(({ id }) => id)).toEqual([0, 1]);

    expect(probe({ kind: "reorder", delayMs: 41 }).seen.map(({ id }) => id)).toEqual([1, 0]);
    expect(probe({ kind: "delay", delayMs: 90 }).seen.map(({ id }) => id)).toEqual([1, 0]);
    expect(probe({ kind: "duplicate", delayMs: 90 }).seen.map(({ id, attempt }) => [id, attempt])).toEqual([[0, 1], [1, 1], [0, 1]]);

    const lost = probe({ kind: "timeout-after-mutation" });
    expect(lost.seen.map(({ id, attempt, kept }) => [id, attempt, kept])).toEqual([[0, 1, 1], [1, 1, 2], [0, 2, 3]]);
    expect(lost.statuses).toContain("timeout");
    expect(probe({ kind: "timeout-after-mutation" }, false).seen).toHaveLength(2);

    const crashed = probe({ kind: "crash", afterYields: 1, downMs: 30 }, false);
    expect(crashed.seen.map(({ kept, remembered }) => [kept, remembered])).toEqual([[1, 1], [2, 1]]);
    expect(crashed.statuses).toBe("crashed,ok");
    expect(probe({ kind: "crash", afterYields: 3, downMs: 30 }).kinds).toContain("killed");

    // Step 1 starts first and is suspended when step 0 takes the node down, so both are lost.
    const shared = probe({ kind: "crash", afterYields: 1, downMs: 30 }, false, -1);
    expect(shared.statuses).toBe("crashed,crashed");

    const skewed = probe({ kind: "clock-skew", skewMs: -5_000 });
    expect(skewed.seen.map(({ now }, index) => now - calm.seen[index]!.now)).toEqual([-5_000, -5_000]);
  });
});

describe("refusals", () => {
  const base = spendSuite(true);

  // admits: algorithmic: a run that checked nothing, or replayed another seed, reported as a pass
  it("refuses what would pass without testing anything", () => {
    expect(() => runDst({ ...base, generate: () => [] })).toThrow(/generated no steps/);
    expect(() => runDst(base, { seeds: { start: 1, count: 0 } })).toThrow(/count >= 1/);
    const forgetful = { "no-overspend": (() => undefined) as unknown as () => boolean };
    expect(runDst({ ...base, invariants: forgetful }).status).toBe("fail");
    const bug = runDst<Spend, undefined, never>({ ...base, invariants: {}, *handle() { throw new Error("bug"); } });
    expect(bug.shrunkCounterexample).toMatchObject({ invariantViolated: "handler-threw", detail: "Error: bug" });
    let drift = 0;
    expect(() => runDst({ ...base, invariants: { drift: () => (drift += 1) !== 9 } })).toThrow(/not deterministic/);
    const spin = runDst<Spend, undefined, never>({ ...base, invariants: {}, *handle() { for (;;) yield; } }, { seeds: { start: 1, count: 1 } });
    expect(spin.shrunkCounterexample?.invariantViolated).toBe("quiesces");
  });

  // admits: boundary-io: argv and env text; `bun test` hides the flag, so the variable has to work alone
  it("reads a pinned seed from the flag or DST_SEED and refuses a malformed or split one", () => {
    expect(readPinnedDstSeed({ argv: ["bun", "x.ts"], env: {} })).toBeUndefined();
    expect(readPinnedDstSeed({ argv: ["--dst-seed=4207"], env: { DST_SEED: "4207" } })).toBe(4207);
    expect(readPinnedDstSeed({ argv: ["--dst-seed", "0"] })).toBe(0);
    for (const text of ["", "abc", "-1", "1.5", "4294967296"]) {
      expect(() => readPinnedDstSeed({ env: { DST_SEED: text } })).toThrow(/integer/);
    }
    expect(() => readPinnedDstSeed({ argv: ["--dst-seed"] })).toThrow(/integer/);
    expect(() => readPinnedDstSeed({ argv: ["--dst-seed=1"], env: { DST_SEED: "2" } })).toThrow(/different seeds/);

    const { seed, reproCommand } = failure(runDst(spendSuite(false)).shrunkCounterexample);
    expect(reproCommand).toBe(`DST_SEED=${seed} bun test --dst-seed=${seed}`);
    vi.stubEnv("DST_SEED", String(seed));
    const replayed = runDst(spendSuite(false), { seeds: { start: 5_000, count: 9 }, regressionSeeds: [1] });
    expect(replayed).toMatchObject({ status: "fail", seedsRun: 1, seedRange: { start: seed, count: 1 } });
    expect(() => assertDstPassed(replayed)).toThrow(`--dst-seed=${seed}`);
  });
});

describe("storage", () => {
  const sql = () => makeSqlDoStorage(makeTestDurableObjectState().state.storage);

  // admits: integration: the Map and the `sql.exec` adapter disagreeing, so a browser pass means nothing over SQLite
  it("behaves the same in memory and over the Durable Object harness", () => {
    const script = (storage: DoStorage) => {
      const value = { n: 1, gone: undefined, list: [null, "x"] };
      storage.put("b:2", value);
      value.n = 9;
      storage.put("b:1", JSON.parse('{"__proto__":{"a":1}}'));
      storage.put("a", 0);
      const undone = () => storage.transactionSync(() => { storage.put("a", 5); storage.delete("b:2"); throw new Error("undo"); });
      expect(undone).toThrow("undo");
      for (const bad of [Number.NaN, 1n, new Date(0), undefined]) expect(() => storage.put("bad", bad)).toThrow(/JSON/);
      return JSON.stringify([storage.list("b:"), storage.get("a"), storage.delete("a"), storage.delete("a"), storage.get("a") ?? null, storage.list().length]);
    };
    expect(script(sql())).toBe(script(makeMemoryDoStorage()));
  });

  // admits: integration: seeds over real SQLite, the harness clock and an Effect handler, in the seed's order
  it("runs one suite over the harness storage, its clock and an Effect", async () => {
    let harness = makeTestDurableObjectState();
    const base = spendSuite(false);
    const suite: typeof base = {
      ...base,
      storage: () => makeSqlDoStorage((harness = makeTestDurableObjectState()).state.storage),
      onClock: (nowMs) => void setClockSync(nowMs),
      *handle(context, message) {
        const drift = yield* dstAwait(runTest(Effect.sync(() => harness.nowMs() - context.now())));
        if (Math.abs(drift) > 60_000) throw new Error(`harness clock is ${drift}ms away`);
        return yield* base.handle(context, message);
      },
    };
    const seeds = { start: 1, count: 3 };
    const report = await runDstAsync(suite, { seeds });
    expect(report.shrunkCounterexample?.invariantViolated).toBe("no-overspend");
    const again = await runDstAsync(suite, { seeds });
    expect(JSON.stringify(again.shrunkCounterexample)).toBe(JSON.stringify(report.shrunkCounterexample));
    expect(() => runDst(suite, { seeds })).toThrow(/runDstAsync/);
  });
});
