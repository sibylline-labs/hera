/**
 * Swaps <target> and kills itself with SIGKILL at <step> (a SwapDirStep), so
 * test/cli-swap-dir.test.ts can look at what a crash there leaves on disk. `completed` on stdout
 * means the run never reached the step.
 *
 *   bun test/fixtures/swap-dir-crash.ts <target> <step>
 */
import * as Effect from "effect/Effect";
import { swapDirAtomic } from "../../src/cli/fs/index.js";

const [target, step] = process.argv.slice(2);
if (!target || !step) {
  process.stderr.write("usage: swap-dir-crash.ts <target> <step>\n");
  process.exit(2);
}

await Effect.runPromise(
  swapDirAtomic({
    target,
    files: { "a.txt": "new a\n", "sub/b.txt": "new b\n" },
    verify: () => Effect.void,
    graceMs: 0,
    faults: (s) => {
      if (s !== step) return;
      process.kill(process.pid, "SIGKILL");
      // Park: nothing after the kill may run, however late the signal lands.
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
    },
  }),
);
process.stdout.write("completed\n");
