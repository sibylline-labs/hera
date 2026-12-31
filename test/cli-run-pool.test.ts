import { describe, expect, it } from "vitest";
import { runPool } from "../src/cli/pool/index.js";

const later = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

describe("runPool", () => {
  // admits: algorithmic: the lane cursor decides how many workers run at once and where each answer lands; no type sees scheduling
  it("keeps to its concurrency and answers in input order", async () => {
    let active = 0;
    let peak = 0;
    const worker = async (ms: number, index: number) => {
      peak = Math.max(peak, ++active);
      await later(ms);
      active--;
      return `${index}:${ms}`;
    };
    expect(await runPool(new Set([30, 5, 20, 1, 10]), worker, { concurrency: 2 })).toEqual(["0:30", "1:5", "2:20", "3:1", "4:10"]);
    expect(peak).toBe(2);
    expect(await runPool([], worker)).toEqual([]);
  });

  // admits: algorithmic: the stop flag and the shared Promise.all decide what starts after a failure and which rejection the caller sees
  it.each([
    { mode: "rejects", fail: (error: Error) => Promise.reject(error) },
    { mode: "throws before it returns a promise", fail: (error: Error): Promise<never> => { throw error; } },
  ])("fails with the worker's own error and starts nothing more when a worker $mode", async ({ fail }) => {
    const unhandled: unknown[] = [];
    const record = (reason: unknown) => unhandled.push(reason);
    process.on("unhandledRejection", record);
    try {
      const first = new Error("first");
      const started: number[] = [];
      const pool = runPool(
        [0, 1, 2, 3, 4],
        async (item) => {
          started.push(item);
          if (item === 0) {
            await later(10);
            throw new Error("second, from a lane still running");
          }
          return item === 1 ? fail(first) : item;
        },
        { concurrency: 2 },
      );
      await expect(pool).rejects.toBe(first);
      await later(30);
      expect(started).toEqual([0, 1]);
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", record);
    }
  });
});
