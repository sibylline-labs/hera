import { describe, expect, it } from "vitest";
import { type ExternalEntityFault, type ExternalEntityTwinOptions, makeExternalEntityTwin, makeMemoryDoStorage } from "../src/testing/dst/index";

const FAULTS: ReadonlyArray<ExternalEntityFault> = ["mutation-503", "lost-request", "lost-reply", "late-echo", "late-webhook", "duplicate-webhook", "untimed-webhook"];
const HOUR_MS = 3_600_000;

/** A twin on a clock the test moves, with only the faults in `on` and one open entity, `e1`. */
const tracker = (seed: number, on: ReadonlyArray<ExternalEntityFault> = [], options: Partial<ExternalEntityTwinOptions> = {}) => {
  const clock = { ms: 1_000 };
  const faults = Object.fromEntries(FAULTS.map((fault) => [fault, on.includes(fault) ? 1 : 0]));
  const twin = makeExternalEntityTwin({ storage: makeMemoryDoStorage(), seed, now: () => clock.ms, faults, ...options });
  const drain = () => {
    clock.ms += HOUR_MS;
    return twin.webhooks.due().map(({ deliveryId, event }) => (twin.webhooks.acknowledge(deliveryId), event));
  };
  twin.create({ id: "e1", state: "open", title: "one" });
  return { clock, twin, drain };
};

describe("ExternalEntityTwin", () => {
  // admits: algorithmic: a caller's recovery is tested against the wrong fault when a refused change is applied or a lost one is not
  it("applies nothing on a 503 or a lost request, and applies and echoes a change whose reply is lost", () => {
    for (const [fault, status] of [["mutation-503", "unavailable"], ["lost-request", "no-answer"]] as const) {
      const refused = tracker(1, [fault]);
      refused.drain();
      expect(refused.twin.mutate("close", "e1", { state: "completed" })).toEqual({ status });
      expect(refused.twin.get("e1")).toMatchObject({ state: "open", updatedAtMs: 1_000 });
      expect(refused.drain()).toEqual([]);
    }

    const lost = tracker(1, ["lost-reply"]);
    lost.drain();
    expect(lost.twin.mutate("close", "e1", { state: "completed" })).toEqual({ status: "no-answer" });
    const { updatedAtMs } = lost.twin.get("e1")!;
    expect(lost.twin.history("e1").map((version) => version.updatedAtMs)).toEqual([1_000, updatedAtMs]);
    // The repeat a caller sends next changes nothing, so it moves no stamp and sends no second echo.
    lost.twin.mutate("close", "e1", { state: "completed" });
    expect(lost.drain()).toMatchObject([{ state: "completed", updatedAtMs, updatedFrom: { state: "open" }, origin: "self" }]);
  });

  // admits: algorithmic: a webhook fault that never fires, or a title edit that reads as a state change, leaves every suite on the twin green for nothing
  it("sends webhooks late, twice and untimed, and names only the field that changed", () => {
    for (let seed = 0; seed < 40; seed += 1) {
      const { twin, drain } = tracker(seed, ["duplicate-webhook", "untimed-webhook"]);
      drain();
      twin.edit("e1", { title: "two" });
      const events = drain();
      expect(events).toHaveLength(2);
      expect(events[0]).toEqual(events[1]);
      expect(events[0]).toEqual({ type: "entity.updated", id: `evt_e1_${1_000 + HOUR_MS}`, entityId: "e1", state: "open", title: "two", updatedFrom: { title: "one" }, origin: "other" });

      // The echo of the first change falls due behind the change someone made after it.
      const late = tracker(seed, ["late-echo"]);
      late.drain();
      late.twin.mutate("close", "e1", { state: "completed" });
      late.clock.ms += 10;
      late.twin.edit("e1", { state: "open" });
      const order = late.drain();
      expect(order.map(({ origin }) => origin)).toEqual(["other", "self"]);
      expect(order[0]!.updatedAtMs!).toBeGreaterThan(order[1]!.updatedAtMs!);
    }
  });

  // admits: algorithmic: a cursor that skips an entity hides one from the caller, and a stamp off the caller's clock makes a mixed watermark look right
  it("pages oldest first through a state, and keeps its stamps off the caller's clock", () => {
    const { clock, twin } = tracker(1, [], { doClockOffsetMs: -5_000 });
    for (const id of ["e2", "e3", "e4"]) twin.create({ id, state: "open", title: id });
    const seen: Array<string> = [];
    for (let page = twin.list({ state: "open", first: 1 }); ; page = twin.list({ state: "open", first: 1, after: page.next })) {
      seen.push(...page.entities.map(({ id }) => id));
      // The entity the cursor stands on leaves the state between two pages.
      if (page.next === "e2") twin.edit("e2", { state: "completed" });
      if (page.next === undefined) break;
    }
    expect(seen).toEqual(["e1", "e2", "e3", "e4"]);
    expect(twin.doNow()).toBe(clock.ms - 5_000);
    // Two changes in one millisecond still get two stamps, in order.
    expect(twin.history("e2").map(({ updatedAtMs }) => updatedAtMs)).toEqual([1_000, 1_001]);
  });
});
