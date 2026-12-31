import { rmSync } from "node:fs";
import { constants as osConstants } from "node:os";
import { hasHostListener, prependHeraSignal } from "../process/process-events.js";

const SIGNALS: readonly NodeJS.Signals[] = ["SIGINT", "SIGQUIT", "SIGTERM", "SIGHUP"];

export interface StageGuard {
  /** The stage still exists and the guard still owns it. */
  readonly isLive: () => boolean;
  /** A signal removed the stage while a host listener kept the process alive. */
  readonly isSignalled: () => boolean;
  /** Delete the stage; the handlers come off two event-loop turns later. */
  readonly remove: () => void;
  /** Keep the stage on disk (a failed rollback's recovery source); the handlers come off as for `remove`. */
  readonly keep: () => void;
}

/** The one released guard whose handlers are still installed. */
let lingering: (() => void) | undefined;

/**
 * A signal that arrives while synchronous code runs is dispatched by a later turn of the event loop,
 * and is lost if its listener has gone by then. One `setImmediate` can run before that turn polls,
 * so wait two. Only the newest released guard lingers: the next one detaches it with its own
 * listeners already installed, so writes awaited back to back do not stack listeners.
 */
function uninstallLater(uninstall: () => void): void {
  if (lingering !== uninstall) lingering?.();
  lingering = uninstall;
  setImmediate(() => setImmediate(uninstall));
}

/**
 * Removes `path` on SIGINT / SIGQUIT / SIGTERM / SIGHUP until `remove` or `keep` is called.
 * A signal still pending at that call reaches the handler afterwards and ends the process.
 *
 * With no host listener, the last of Hera's listeners to run (a stage guard or child forwarding)
 * re-raises, so the process still dies by the signal.
 * When a host listener keeps the process alive, the stage is gone and the write cannot finish:
 * the listeners run, then the process exits with the shell's `128 + signal` status.
 */
export function guardStage(path: string): StageGuard {
  let live = true;
  let signalled = false;
  const handlers = new Map<NodeJS.Signals, () => void>();
  const uninstall = () => {
    for (const [sig, h] of handlers) process.removeListener(sig, h);
    handlers.clear();
  };
  const settle = () => {
    live = false;
    if (handlers.size > 0) uninstallLater(uninstall);
  };
  const deleteStage = () => rmSync(path, { recursive: true, force: true });
  for (const sig of SIGNALS) {
    const h = () => {
      const removedStage = live;
      const hosted = hasHostListener(sig);
      if (removedStage && hosted) signalled = true;
      // At once, not later: the re-raise below needs this listener gone.
      live = false;
      uninstall();
      if (removedStage) deleteStage();
      if (process.listenerCount(sig) === 0) process.kill(process.pid, sig);
      else if (removedStage && hosted) setImmediate(() => process.exit(128 + (osConstants.signals[sig] ?? 0)));
    };
    handlers.set(sig, h);
    prependHeraSignal(sig, h);
  }
  return {
    isLive: () => live,
    isSignalled: () => signalled,
    remove: () => {
      settle();
      deleteStage();
    },
    keep: settle,
  };
}
