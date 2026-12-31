import { type ChildProcess, spawn } from "node:child_process";
import { scrubFreeText } from "../errors/scrubber.js";
import { exitStatus } from "./exit-status.js";
import {
  USE_PROCESS_GROUP, hasAnyLiveTarget, hasLiveDescendants, interruptTrackedSubtree,
  refreshTrackedTree, registerLiveChild, armSignalForwarding, disarmIdleSignalForwarding, signalTrackedSubtree, unregisterLiveChild,
} from "./process-group.js";
import type { RunResult, RunSpec } from "./types.js";

export const DEFAULT_KILL_GRACE_MS = 2_000;
const POST_SIGKILL_PIPE_WAIT_MS = 50;
export const POST_SIGKILL_REAP_WAIT_MS = 2_000;
export const POST_SIGKILL_REAP_POLL_MS = 10;

/**
 * Builds child environment, stripping `BUN_CONFIG_VERBOSE_FETCH` and setting
 * `_ERIS_SHIM_IGNORED="1"`.
 */
export function buildChildEnv(
  overrides: Readonly<Record<string, string | undefined>> | undefined,
): NodeJS.ProcessEnv {
  const merged: NodeJS.ProcessEnv = { ...process.env };
  if (overrides) {
    for (const [key, value] of Object.entries(overrides)) {
      if (value === undefined) {
        delete merged[key];
      } else {
        merged[key] = value;
      }
    }
  }
  delete merged.BUN_CONFIG_VERBOSE_FETCH;
  merged._ERIS_SHIM_IGNORED = "1";
  return merged;
}

function destroyChildStreams(proc: ChildProcess): void {
  try {
    proc.stdout?.destroy();
    proc.stderr?.destroy();
    proc.stdin?.destroy();
  } catch {
    // Ignore pipe destroy errors
  }
}

export function executeChildProcess(spec: RunSpec): {
  readonly promise: Promise<RunResult>;
  readonly interrupt: () => Promise<void>;
} {
  const killGraceMs = spec.killGraceMs ?? DEFAULT_KILL_GRACE_MS;
  let child: ChildProcess | undefined;
  let settled = false;
  let timedOut = false;
  let escalated = false;
  let spawned = false;
  let procClosed = false;
  let pipesDrained = false;
  let reapDeadline = 0;
  const trackedPids = new Set<number>();
  const trackedPgids = new Set<number>();
  let timeoutTimer: ReturnType<typeof setTimeout> | undefined;
  let escalateTimer: ReturnType<typeof setTimeout> | undefined;
  let postKillPipeTimer: ReturnType<typeof setTimeout> | undefined;
  let reapPollTimer: ReturnType<typeof setTimeout> | undefined;

  const clearTimers = (): void => {
    if (timeoutTimer !== undefined) clearTimeout(timeoutTimer);
    if (escalateTimer !== undefined) clearTimeout(escalateTimer);
    if (postKillPipeTimer !== undefined) clearTimeout(postKillPipeTimer);
    if (reapPollTimer !== undefined) clearTimeout(reapPollTimer);
    timeoutTimer = escalateTimer = postKillPipeTimer = reapPollTimer = undefined;
  };

  let resolvePromise!: (res: RunResult) => void;

  const promise = new Promise<RunResult>((resolve) => {
    resolvePromise = resolve;

    armSignalForwarding();
    try {
      child = spawn(spec.cmd, [...(spec.args ?? [])], {
        cwd: spec.cwd,
        env: buildChildEnv(spec.env),
        detached: USE_PROCESS_GROUP,
        stdio: ["pipe", "pipe", "pipe"],
      });
    } catch (err) {
      disarmIdleSignalForwarding();
      settled = true;
      const msg = err instanceof Error ? err.message : String(err);
      resolve({
        exitCode: 127,
        stdout: "",
        stderr: scrubFreeText(msg).text,
        timedOut: false,
      });
      return;
    }

    const proc = child;
    if (proc.pid !== undefined) {
      trackedPids.add(proc.pid);
      if (USE_PROCESS_GROUP) trackedPgids.add(proc.pid);
    }
    registerLiveChild(proc, trackedPids, trackedPgids);
    const outChunks: Buffer[] = [];
    const errChunks: Buffer[] = [];

    const finish = (code: number | null, signal: NodeJS.Signals | null = null): void => {
      if (settled) return;
      settled = true;
      clearTimers();
      unregisterLiveChild(proc);
      resolve({
        ...(timedOut ? { exitCode: 124 } : exitStatus(code, signal)),
        stdout: Buffer.concat(outChunks).toString("utf8"),
        stderr: Buffer.concat(errChunks).toString("utf8"),
        timedOut,
        ...(escalated ? { escalated: true } : {}),
        ...(proc.pid !== undefined ? { pid: proc.pid } : {}),
      });
    };

    const scheduleReapPoll = (): void => {
      if (settled || reapPollTimer !== undefined) return;
      reapPollTimer = setTimeout(() => {
        reapPollTimer = undefined;
        pollPostKillReap();
      }, POST_SIGKILL_REAP_POLL_MS);
      reapPollTimer.unref?.();
    };

    const pollPostKillReap = (): void => {
      if (settled) return;
      const live = hasAnyLiveTarget(trackedPids, trackedPgids);
      if ((!live && (procClosed || pipesDrained)) || Date.now() >= reapDeadline) {
        destroyChildStreams(proc);
        finish(124);
        return;
      }
      if (live) signalTrackedSubtree(proc, "SIGKILL", trackedPids, trackedPgids);
      scheduleReapPoll();
    };

    proc.once("spawn", () => {
      spawned = true;
      if (proc.pid !== undefined) {
        trackedPids.add(proc.pid);
        if (USE_PROCESS_GROUP) trackedPgids.add(proc.pid);
      }
    });

    proc.stdout?.on("data", (chunk: Buffer) => {
      outChunks.push(chunk);
      if (spec.streamStdout === true) process.stdout.write(chunk);
      else if (typeof spec.streamStdout === "function") {
        spec.streamStdout(chunk.toString("utf8"));
      }
    });

    proc.stderr?.on("data", (chunk: Buffer) => {
      errChunks.push(chunk);
      if (spec.streamStderr === true) process.stderr.write(chunk);
      else if (typeof spec.streamStderr === "function") {
        spec.streamStderr(chunk.toString("utf8"));
      }
    });

    if (spec.stdin !== undefined && proc.stdin) {
      proc.stdin.on("error", () => {});
      proc.stdin.write(spec.stdin);
      proc.stdin.end();
    } else if (proc.stdin) {
      proc.stdin.end();
    }

    if (spec.timeoutMs !== undefined && spec.timeoutMs > 0) {
      timeoutTimer = setTimeout(() => {
        if (settled) return;
        timedOut = true;
        signalTrackedSubtree(proc, "SIGTERM", trackedPids, trackedPgids);
        escalateTimer = setTimeout(() => {
          if (settled) return;
          escalated = true;
          reapDeadline = Date.now() + POST_SIGKILL_REAP_WAIT_MS;
          signalTrackedSubtree(proc, "SIGKILL", trackedPids, trackedPgids);
          postKillPipeTimer = setTimeout(() => {
            if (settled) return;
            pipesDrained = true;
            destroyChildStreams(proc);
            pollPostKillReap();
          }, POST_SIGKILL_PIPE_WAIT_MS);
          postKillPipeTimer.unref?.();
          scheduleReapPoll();
        }, killGraceMs);
        escalateTimer.unref?.();
      }, spec.timeoutMs);
      timeoutTimer.unref?.();
    }

    proc.on("error", (err) => {
      if (!spawned) {
        errChunks.push(Buffer.from(scrubFreeText(err.message).text, "utf8"));
        finish(127);
      }
    });

    proc.on("close", (code, signal) => {
      procClosed = true;
      if (timedOut && proc.pid !== undefined) {
        if (escalated) {
          pollPostKillReap();
          return;
        }
        refreshTrackedTree(proc.pid, trackedPids, trackedPgids);
        if (hasLiveDescendants(proc.pid, trackedPids, trackedPgids, true)) return;
      }
      finish(code, signal);
    });
  });

  const interrupt = async (): Promise<void> => {
    clearTimers();
    const proc = child;
    if (!proc) return;
    unregisterLiveChild(proc);

    const rootPid = proc.pid;
    if (
      await interruptTrackedSubtree(
        proc,
        killGraceMs,
        POST_SIGKILL_REAP_WAIT_MS,
        POST_SIGKILL_REAP_POLL_MS,
        trackedPids,
        trackedPgids,
      )
    ) {
      escalated = true;
    }

    destroyChildStreams(proc);
    if (!settled) {
      settled = true;
      resolvePromise({
        exitCode: 130,
        stdout: "",
        stderr: "",
        timedOut: false,
        ...(escalated ? { escalated: true } : {}),
        ...(rootPid !== undefined ? { pid: rootPid } : {}),
      });
    }
  };

  return { promise, interrupt };
}
