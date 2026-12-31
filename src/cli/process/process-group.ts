import type { ChildProcess } from "node:child_process";
import { isPidAlive } from "../fs/lock-helpers.js";
import { hasHostListener, onHeraSignal, onProcessExit } from "./process-events.js";
import { psSnapshotWithPgids, subtree } from "./runner.js";
import { FORWARDED_SIGNALS, holdPendingSignals } from "./signal-hold.js";

/**
 * POSIX platforms place each supervised child in a dedicated process group (`detached: true`
 * without `unref()`), so `-rootPid` reaches reparented descendants atomically in the kernel.
 */
export const USE_PROCESS_GROUP: boolean = process.platform !== "win32";

interface LiveChildEntry {
  readonly trackedPids: Set<number>;
  readonly trackedPgids: Set<number>;
}

/**
 * Checks whether any member (including unreaped zombies) of POSIX process group `pgid`
 * still exists in the OS process table (`kill(-pgid, 0)`).
 */
export function isProcessGroupAlive(pgid: number): boolean {
  if (!USE_PROCESS_GROUP || !Number.isInteger(pgid) || pgid <= 0) {
    return false;
  }
  try {
    process.kill(-pgid, 0);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    return code === "EPERM";
  }
}

/**
 * Sends `sig` to every process in POSIX process group `pgid` (`kill(-pgid, sig)`).
 */
export function signalProcessGroup(pgid: number, sig: NodeJS.Signals): void {
  if (!USE_PROCESS_GROUP || !Number.isInteger(pgid) || pgid <= 0) return;
  try {
    process.kill(-pgid, sig);
  } catch {
    // ESRCH / EPERM — process group already exited
  }
}

/**
 * Refreshes `trackedPids` and `trackedPgids` from a live `ps` snapshot and returns
 * all known PIDs in leaves-first order (`rootPid` last) plus the live PGID map.
 */
export function refreshTrackedTree(
  rootPid: number,
  trackedPids: Set<number>,
  trackedPgids: Set<number>,
): {
  readonly orderedPids: number[];
  readonly pgidByPid: ReadonlyMap<number, number>;
} {
  trackedPids.add(rootPid);
  if (USE_PROCESS_GROUP) trackedPgids.add(rootPid);

  const snap = psSnapshotWithPgids();
  const selfPgid = snap.pgidByPid.get(process.pid);
  const targets = subtree(rootPid, snap.byParent);
  const seen = new Set<number>(targets);

  for (const pid of targets) {
    trackedPids.add(pid);
    if (USE_PROCESS_GROUP) {
      const pgid = snap.pgidByPid.get(pid);
      if (
        pgid !== undefined &&
        pgid > 1 &&
        pgid !== process.pid &&
        pgid !== selfPgid
      ) {
        trackedPgids.add(pgid);
      }
    }
  }

  for (const extraPid of trackedPids) {
    if (!seen.has(extraPid)) {
      seen.add(extraPid);
      targets.unshift(extraPid);
    }
  }

  return { orderedPids: targets, pgidByPid: snap.pgidByPid };
}

/**
 * Signals a supervised child's dedicated process group(s) and `ps`-discovered descendant
 * tree. Non-`SIGKILL` signals skip per-PID delivery when `kill(-pgid, sig)` already covered
 * that PID's current process group, avoiding duplicate `SIGTERM` delivery to catching children.
 */
export function signalTrackedSubtree(
  proc: ChildProcess,
  sig: NodeJS.Signals,
  trackedPids: Set<number>,
  trackedPgids: Set<number>,
): void {
  const rootPid = proc.pid;
  if (rootPid === undefined) {
    try {
      proc.kill(sig);
    } catch {
      // Ignore
    }
    return;
  }

  const { orderedPids, pgidByPid } = refreshTrackedTree(
    rootPid,
    trackedPids,
    trackedPgids,
  );
  for (const pgid of trackedPgids) {
    signalProcessGroup(pgid, sig);
  }
  for (const pid of orderedPids) {
    if (sig !== "SIGKILL" && USE_PROCESS_GROUP) {
      const pgid = pgidByPid.get(pid);
      if (pgid !== undefined && trackedPgids.has(pgid)) continue;
    }
    try {
      process.kill(pid, sig);
    } catch {
      // ESRCH / EPERM — already exited
    }
  }
}

/**
 * Checks whether any descendant of `rootPid` remains alive (or un-reaped).
 * Once `rootClosed` is true (`proc` itself has exited and been reaped before `"close"`),
 * any remaining member in process group `rootPid` is a surviving descendant.
 */
export function hasLiveDescendants(
  rootPid: number,
  trackedPids: ReadonlySet<number>,
  trackedPgids: ReadonlySet<number>,
  rootClosed: boolean,
): boolean {
  for (const pid of trackedPids) {
    if (pid !== rootPid && isPidAlive(pid)) return true;
  }
  if (USE_PROCESS_GROUP) {
    for (const pgid of trackedPgids) {
      if (pgid !== rootPid && isProcessGroupAlive(pgid)) return true;
    }
    if (rootClosed && !isPidAlive(rootPid) && isProcessGroupAlive(rootPid)) {
      return true;
    }
  }
  return false;
}

/**
 * Checks whether any process or unreaped zombie remains across `trackedPgids` or `trackedPids`.
 */
export function hasAnyLiveTarget(
  trackedPids: ReadonlySet<number>,
  trackedPgids: ReadonlySet<number>,
): boolean {
  if (USE_PROCESS_GROUP) {
    for (const pgid of trackedPgids) {
      if (isProcessGroupAlive(pgid)) return true;
    }
  }
  for (const pid of trackedPids) {
    if (isPidAlive(pid)) return true;
  }
  return false;
}

const liveChildren = new Map<ChildProcess, LiveChildEntry>();
let exitHandlerInstalled = false;
const signalHandlers = new Map<NodeJS.Signals, () => void>();

/** Signals every supervised child that is still running. */
export function terminateAllLiveChildren(sig: NodeJS.Signals): void {
  for (const [child, entry] of liveChildren) {
    signalTrackedSubtree(child, sig, entry.trackedPids, entry.trackedPgids);
  }
}

/** Removes the forwarding handlers, so a listener count sees only the other listeners. */
export function releaseSignalHandlers(): void {
  for (const [sig, handler] of signalHandlers) {
    process.removeListener(sig, handler);
  }
  signalHandlers.clear();
}

/** Releases forwarding outside a signal's dispatch, where one may still be pending. */
function releaseIdleSignalHandlers(): void {
  if (signalHandlers.size === 0) return;
  holdPendingSignals();
  releaseSignalHandlers();
}

function ensureSignalHandlers(): void {
  if (signalHandlers.size > 0) return;
  for (const sig of FORWARDED_SIGNALS) {
    const handler = (): void => {
      releaseSignalHandlers();
      if (hasHostListener(sig)) {
        // After the dispatch, so that a stage guard still to run does not find forwarding again.
        queueMicrotask(rearmLiveChildren);
        return;
      }
      terminateAllLiveChildren(sig === "SIGINT" ? "SIGINT" : "SIGTERM");
      // A stage guard still to run re-raises instead: a signal raised beside its listener is lost.
      if (process.listenerCount(sig) === 0) process.kill(process.pid, sig);
    };
    signalHandlers.set(sig, handler);
    onHeraSignal(sig, handler);
  }
}

/**
 * Starts forwarding before a supervised child is spawned: a signal that lands while the child starts
 * is then handled on a later turn of the event loop, when the child is registered.
 */
export function armSignalForwarding(): void {
  ensureSignalHandlers();
}

/** Removes the handlers again when the spawn threw and no other child is running. */
export function disarmIdleSignalForwarding(): void {
  if (liveChildren.size === 0) releaseIdleSignalHandlers();
}

/** Installs the signal handlers again for supervised children still running, after a release. */
export function rearmLiveChildren(): void {
  if (liveChildren.size > 0) ensureSignalHandlers();
}

export function registerLiveChild(
  proc: ChildProcess,
  trackedPids: Set<number>,
  trackedPgids: Set<number>,
): void {
  if (!exitHandlerInstalled) {
    exitHandlerInstalled = true;
    onProcessExit(() => {
      terminateAllLiveChildren("SIGTERM");
    });
  }
  liveChildren.set(proc, { trackedPids, trackedPgids });
  ensureSignalHandlers();
}

export function unregisterLiveChild(proc: ChildProcess): void {
  liveChildren.delete(proc);
  if (liveChildren.size === 0) releaseIdleSignalHandlers();
}

export async function interruptTrackedSubtree(
  proc: ChildProcess,
  killGraceMs: number,
  reapWaitMs: number,
  reapPollMs: number,
  trackedPids: Set<number>,
  trackedPgids: Set<number>,
): Promise<boolean> {
  if (proc.pid === undefined) {
    signalTrackedSubtree(proc, "SIGKILL", trackedPids, trackedPgids);
    return false;
  }
  signalTrackedSubtree(proc, "SIGTERM", trackedPids, trackedPgids);
  const deadline = Date.now() + killGraceMs;
  while (Date.now() < deadline && hasAnyLiveTarget(trackedPids, trackedPgids)) {
    await new Promise((r) => setTimeout(r, 15));
  }
  if (!hasAnyLiveTarget(trackedPids, trackedPgids)) return false;
  signalTrackedSubtree(proc, "SIGKILL", trackedPids, trackedPgids);
  const killDeadline = Date.now() + reapWaitMs;
  while (Date.now() < killDeadline && hasAnyLiveTarget(trackedPids, trackedPgids)) {
    await new Promise((r) => setTimeout(r, reapPollMs));
    if (hasAnyLiveTarget(trackedPids, trackedPgids)) {
      signalTrackedSubtree(proc, "SIGKILL", trackedPids, trackedPgids);
    }
  }
  return true;
}
