import { prependHeraSignal } from "./process-events.js";

/** The signals a CLI forwards to its supervised children. */
export const FORWARDED_SIGNALS: readonly NodeJS.Signals[] = ["SIGINT", "SIGTERM", "SIGHUP", "SIGQUIT"];

const held = new Map<NodeJS.Signals, () => void>();
let timer: NodeJS.Immediate | undefined;

function drop(): void {
  clearImmediate(timer);
  for (const [sig, listener] of held) process.removeListener(sig, listener);
  held.clear();
}

/**
 * Call before detaching signal listeners. A signal that arrived while synchronous code ran is
 * dispatched by a later turn of the event loop, and is lost if no listener is left by then. This
 * stands in for two turns and ends the process by that signal. It does nothing while any other
 * listener is installed. It is prepended, so a host's `once` listener is still there to be counted.
 */
export function holdPendingSignals(): void {
  if (held.size === 0) {
    for (const sig of FORWARDED_SIGNALS) {
      const listener = (): void => {
        drop();
        if (process.listenerCount(sig) === 0) process.kill(process.pid, sig);
      };
      held.set(sig, listener);
      prependHeraSignal(sig, listener);
    }
  }
  // One `setImmediate` can run before the loop polls for signals, so wait two.
  clearImmediate(timer);
  timer = setImmediate(() => {
    timer = setImmediate(drop);
  });
}
