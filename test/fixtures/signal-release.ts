/**
 * Sends <SIG> to itself just before <site> detaches its signal listeners, so the signal is still
 * pending then. `survived` is printed by a process that lost it. `--once-listener` registers a
 * host's `process.once` shutdown, which prints `cleanup done` 50 ms later.
 *
 *   bun test/fixtures/signal-release.ts <site> <SIG> [--once-listener]
 */
import { ChildProcess } from "node:child_process";
import { writeSync } from "node:fs";
import { setTimeout } from "node:timers/promises";
import { executeInteractiveChild } from "../../src/cli/process/interactive.js";
import { registerLiveChild, unregisterLiveChild } from "../../src/cli/process/process-group.js";
import { executeChildProcess } from "../../src/cli/process/spawn.js";

const [site, name, flag] = process.argv.slice(2);
const sig = name as NodeJS.Signals;
const raise = () => process.kill(process.pid, sig);
/** A spawn that throws, after raising the signal while its options are read. */
const unstartable = { cmd: "", get env() { raise(); return undefined; } };

if (flag === "--once-listener") process.once(sig, () => setTimeout(50).then(() => writeSync(1, "cleanup done\n")));

if (site === "last-child-closed") {
  const child = new ChildProcess();
  registerLiveChild(child, new Set(), new Set());
  raise();
  unregisterLiveChild(child);
} else if (site === "spawn-threw") {
  await executeChildProcess(unstartable).promise;
} else if (site === "interactive-spawn-threw") {
  await executeInteractiveChild(unstartable).promise.catch(() => {});
} else {
  // `release` removes the exit listener first, with every signal listener still to come off.
  const emitter: NodeJS.EventEmitter = process;
  const remove = emitter.removeListener;
  emitter.removeListener = function (event, listener) {
    if (event === "exit") raise();
    return remove.call(this, event, listener);
  };
  await executeInteractiveChild({ cmd: "true" }).promise;
}
await setTimeout(flag === "--once-listener" ? 200 : 50);
writeSync(1, "survived\n");
