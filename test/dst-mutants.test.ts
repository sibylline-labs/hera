import { describe, expect, it } from "vitest";
import { checkDstMutants, DST_OBLIGATION_SUITES, type DstMutant } from "../src/testing/dst/obligations/index";

const suite = DST_OBLIGATION_SUITES.find(({ name }) => name === "value-conservation")!;
const rounding = suite.mutants.find(({ name }) => name === "rounding-bug")!;
const check = (mutants: ReadonlyArray<DstMutant>) => checkDstMutants({ name: suite.name, mutants }, { seed: 1, count: 100 });

describe("DST mutant gate", () => {
  // admits: algorithmic: a suite that cannot fail is reported green, by declaring no broken variant or one nothing catches
  it("refuses no mutant, a mutant that passes and a mutant caught by another invariant", () => {
    expect(check([])).toEqual(["value-conservation declares no mutant"]);
    const hardened: DstMutant = { ...rounding, name: "not-broken", report: (o) => suite.report(o) };
    expect(check([hardened])).toEqual(["value-conservation: mutant not-broken passed, expected entries-balance"]);
    expect(check([{ ...rounding, invariant: "no-negative-balance" }])).toEqual([
      "value-conservation: mutant rounding-bug tripped entries-balance, expected no-negative-balance",
    ]);
    expect(check([rounding])).toEqual([]);
  });
});
