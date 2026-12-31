import { describe, expect, it } from "vitest";
import { HeraConfig } from "../src/core/config/index.js";

const REFUSED = [undefined, "", "0", "000", "-5", "+3", "3.5", "1e3", "0x10", " 8", "8 ", "8\n", "٣", "banana"];

describe("HeraConfig.positiveInt", () => {
  // admits: algorithmic: a sign, a decimal, zero or an over-long value read as a number turns a
  // bound into NaN, 0 or Infinity. The input is a run-time string, so no type or lint sees it.
  it("reads a positive whole number and answers the fallback for anything else", () => {
    expect(["1", "16", "008", "9007199254740991"].map((raw) => HeraConfig.positiveInt(raw, 5))).toEqual([
      1, 16, 8, 9007199254740991,
    ]);
    for (const raw of [...REFUSED, "9007199254740992", "9".repeat(400)]) {
      expect(HeraConfig.positiveInt(raw, 5), JSON.stringify(raw)).toBe(5);
    }
  });
});

describe("HeraConfig.positiveSecondsMs", () => {
  // admits: algorithmic: a fallback left in seconds, or a product past the safe range, is still a
  // `number` to the compiler.
  it("answers milliseconds for the value and for the fallback, which is in seconds", () => {
    expect(["1", "120", "9007199254740"].map((raw) => HeraConfig.positiveSecondsMs(raw, 60))).toEqual([
      1_000, 120_000, 9007199254740000,
    ]);
    for (const raw of [...REFUSED, "9007199254741", "9".repeat(400)]) {
      expect(HeraConfig.positiveSecondsMs(raw, 60), JSON.stringify(raw)).toBe(60_000);
    }
  });
});
