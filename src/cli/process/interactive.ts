import { spawn } from "node:child_process";
import { constants } from "node:os";
import { onProcessExit, onProcessSignal } from "./process-events.js";
import {
  interruptTrackedSubtree,
  rearmLiveChildren,
  signalTrackedSubtree,
  terminateAllLiveChildren,
} from "./process-group.js";
import {
  DEFAULT_KILL_GRACE_MS,
  POST_SIGKILL_REAP_POLL_MS,
  POST_SIGKILL_REAP_WAIT_MS,
  buildChildEnv,
} from "./spawn.js";
import { captureTerminal } from "./terminal.js";
import type { InteractiveResult, InteractiveSpec } from "./types.js";

/** Sent by the terminal to the whole foreground group, so the child already has them. */
const CHILD_SIGNALS: readonly NodeJS.Signals[] = ["SIGINT", "SIGQUIT"];
/** Aimed at this process: they stop the child first, then this process. */
const OWN_SIGNALS: readonly NodeJS.Signals[] = ["SIGTERM", "SIGHUP"];

/**
 * Runs `spec` on this process's own stdio, with no capture and no deadline. The child stays in this
 * process's group, which keeps it in the terminal's foreground. However it ends, and when this
 * process is interrupted, signalled or calls `process.exit`, the terminal is restored to the state
 * it had before the child started. Rejects when the child cannot be started.
 */
export function executeInteractiveChild(spec: InteractiveSpec): {
  readonly promise: Promise<InteractiveResult>;
  readonly interrupt: () => Promise<void>;
} {
  let stop = (): Promise<void> => Promise.resolve();

  const promise = new Promise<InteractiveResult>((resolve, reject) => {
    const restoreTerminal = captureTerminal();
    const proc = spawn(spec.cmd, [...(spec.args ?? [])], {
      cwd: spec.cwd,
      env: buildChildEnv(spec.env),
      stdio: "inherit",
    });
    const pids = new Set<number>(proc.pid === undefined ? [] : [proc.pid]);
    const pgids = new Set<number>();
    const listeners = new Map<NodeJS.Signals, () => void>();
    let stopping: Promise<unknown> | undefined;
    let received: NodeJS.Signals | undefined;

    stop = async () => {
      stopping ??= interruptTrackedSubtree(
        proc,
        spec.killGraceMs ?? DEFAULT_KILL_GRACE_MS,
        POST_SIGKILL_REAP_WAIT_MS,
        POST_SIGKILL_REAP_POLL_MS,
        pids,
        pgids,
      );
      await stopping;
    };

    // The runtime itself puts the terminal's modes back when it exits normally.
    const onExit = (): void => signalTrackedSubtree(proc, "SIGTERM", pids, pgids);

    const release = (): void => {
      process.removeListener("exit", onExit);
      for (const [sig, listener] of listeners) process.removeListener(sig, listener);
      restoreTerminal();
      if (received !== undefined && process.listenerCount(received) === 0) {
        terminateAllLiveChildren("SIGTERM");
        process.kill(process.pid, received);
      }
      rearmLiveChildren();
    };

    for (const sig of CHILD_SIGNALS) listeners.set(sig, () => {});
    for (const sig of OWN_SIGNALS) {
      listeners.set(sig, () => {
        received ??= sig;
        void stop();
      });
    }
    for (const [sig, listener] of listeners) onProcessSignal(sig, listener);
    onProcessExit(onExit);

    proc.on("error", (err) => {
      if (proc.pid !== undefined) return;
      release();
      reject(err);
    });
    proc.once("close", async (code, signal) => {
      if (proc.pid === undefined) return;
      // A descendant the stop is still waiting on may hold the terminal in its own modes.
      await stopping;
      release();
      resolve(
        signal === null
          ? { exitCode: code ?? 1 }
          : { exitCode: 128 + constants.signals[signal], signal },
      );
    });
  });

  return {
    promise,
    interrupt: async () => {
      await stop();
      await promise.catch(() => {});
    },
  };
}
