/**
 * Starts a pair write into <dir> and holds it mid-write, printing `holding` once there, so
 * test/cli-pair-writer.test.ts can deliver a real signal from outside. The hold parks at <step>
 * (a PairStep); the default, `write-plain`, is after the stage exists and `.env` is being
 * written, before the secret file is staged.
 *
 * `--sibling-listener` registers a SIGTERM listener that does nothing, the way an embedding host's
 * own handler sits beside the writer's. `--settling-listener` registers one that also lets the
 * held step settle, the way a host aborts in-flight work on the same signal. `--dev-vars` hands the
 * writer bytes for a third file.
 *
 * `--child-first` runs a supervised child before the stage exists and `--child-last` starts it at the
 * hold, so both orders of the two signal listeners occur. Its pid is written to <dir>/child.pid.
 *
 * `rename-*` and `rollback-*` run inside the synchronous rename set, where a returned promise is
 * not awaited, so a hold there blocks the thread: that is for SIGKILL only.
 *
 * `--self-signal=<SIG>` sends <SIG> to this process at <step> and carries on, so the signal is still
 * pending when the write finishes. `--in-io` starts the write from an I/O callback, the event-loop
 * phase where one `setImmediate` runs before pending signals are read. `--once-listener` registers a
 * host's `process.once` SIGINT shutdown, which prints `cleanup done` 50 ms later.
 *
 *   bun test/fixtures/pair-writer-hold.ts <dir> [step] [--self-signal=<SIG>] [--in-io] [--dev-vars] [--sibling-listener] [--settling-listener]
 *     [--child-first | --child-last]
 */
import { existsSync, readFile, statSync, writeSync } from "node:fs";
import { join } from "node:path";
import { setTimeout } from "node:timers/promises";
import { type PairStep, writePair } from "../../src/cli/fs/atomic-pair-writer.js";
import { executeChildProcess } from "../../src/cli/process/spawn.js";

const args = process.argv.slice(2);
const withDevVars = args.includes("--dev-vars");
const [dir, step] = args.filter((a) => !a.startsWith("--"));
if (!dir) {
  process.stderr.write("usage: pair-writer-hold.ts <dir> [step] [--dev-vars]\n");
  process.exit(2);
}
if (args.includes("--sibling-listener")) process.on("SIGTERM", () => {});
let settleHold: () => void = () => {};
if (args.includes("--once-listener")) process.once("SIGINT", () => setTimeout(50).then(() => writeSync(1, "cleanup done\n")));
if (args.includes("--settling-listener")) process.on("SIGTERM", () => settleHold());
const holdAt = (step ?? "write-plain") as PairStep;
const inRenameSet = /^(rename|rollback)-/.test(holdAt);
const startChild = async () => {
  const pidFile = join(dir, "child.pid");
  const script = `require("node:fs").writeFileSync(process.argv[1], String(process.pid)); setInterval(() => {}, 1000)`;
  void executeChildProcess({ cmd: process.execPath, args: ["-e", script, pidFile] }).promise;
  while (!existsSync(pidFile) || statSync(pidFile).size === 0) await setTimeout(10);
};
if (args.includes("--child-first")) await startChild();
const selfSignal = args.find((a) => a.startsWith("--self-signal="))?.slice("--self-signal=".length);

const write = () => writePair(
  dir,
  "NEW=2\n",
  "S=new\n",
  {
    faults: async (s) => {
      if (s !== holdAt) return;
      if (selfSignal !== undefined) {
        process.kill(process.pid, selfSignal);
        return;
      }
      if (args.includes("--child-last")) await startChild();
      writeSync(1, "holding\n");
      if (inRenameSet) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
      await new Promise<void>((resolve) => {
        settleHold = resolve;
        setInterval(() => {}, 1000);
      });
    },
  },
  withDevVars ? "NEW_DEV=2\n" : undefined,
);
if (args.includes("--in-io")) await new Promise<void>((done) => readFile(dir + "/.env", () => done(write().then(() => {}))));
else await write();
process.stdout.write("completed\n");
