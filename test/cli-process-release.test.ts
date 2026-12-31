import { spawnSync } from "node:child_process";
import path from "node:path";
import { setImmediate } from "node:timers/promises";
import { describe, expect, test } from "vitest";
import { FORWARDED_SIGNALS, holdPendingSignals } from "../src/cli/process/signal-hold.js";
import { noCore } from "./fixtures/no-core.js";

const RELEASE = path.join(import.meta.dirname, "fixtures/signal-release.ts");

const run = (...args: string[]) => {
  const { signal, status, stdout } = spawnSync(...noCore("bun", [RELEASE, ...args]), { encoding: "utf8", timeout: 20_000 });
  return { signal, status, stdout };
};

describe("a signal pending as signal listeners are released", () => {
  // admits: boundary-io: signal delivery against listener removal is process state.
  test.each([
    ["last-child-closed", "SIGTERM"],
    ["last-child-closed", "SIGQUIT"],
    ["spawn-threw", "SIGHUP"],
    ["interactive-spawn-threw", "SIGTERM"],
    ["interactive-released", "SIGINT"],
    ["interactive-released", "SIGTERM"],
  ])("%s: %s ends the process", (site, signal) => {
    expect(run(site, signal)).toEqual({ signal, status: null, stdout: "" });
  });

  // admits: boundary-io: a `once` listener is gone before a later Hera listener counts it, which only dispatch order shows.
  test.each(["last-child-closed", "interactive-released"])("%s: a host `once` shutdown finishes", (site) => {
    expect(run(site, "SIGINT", "--once-listener")).toEqual({ signal: null, status: 0, stdout: "cleanup done\nsurvived\n" });
  });

  // admits: integration: a stand-in per release stacks listeners, and node warns at eleven.
  test("releases back to back share one listener per signal, gone two turns later", async () => {
    const count = () => FORWARDED_SIGNALS.map((sig) => process.listenerCount(sig));
    const before = count();
    for (let i = 0; i < 12; i++) holdPendingSignals();
    expect(count()).toEqual(before.map((n) => n + 1));
    await setImmediate();
    await setImmediate();
    await setImmediate();
    expect(count()).toEqual(before);
  });
});
