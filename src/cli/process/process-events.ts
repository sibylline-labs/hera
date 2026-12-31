const exitListeners = () => process.listeners("exit");
type ProcessExitListener = ReturnType<typeof exitListeners>[number];

const signalListeners = (sig: NodeJS.Signals) => process.listeners(sig);
type ProcessSignalListener = ReturnType<typeof signalListeners>[number];

/**
 * Registers an `"exit"` listener on `process` through `NodeJS.EventEmitter` so an ambient
 * `NodeJS.Process.on` overload augmentation (such as `bun-types` `"memoryPressure"` over an
 * `EventEmitter`-inherited `Process`) cannot shadow `"exit"`, while keeping the listener
 * signature derived from `process.listeners("exit")` with no cast.
 */
export function onProcessExit(listener: ProcessExitListener): void {
  const emitter: NodeJS.EventEmitter = process;
  emitter.on("exit", listener);
}

/**
 * Registers a POSIX signal listener on `process` through `NodeJS.EventEmitter` with its
 * listener signature derived from `process.listeners(sig)` and no cast.
 */
export function onProcessSignal(
  sig: NodeJS.Signals,
  listener: ProcessSignalListener,
): void {
  const emitter: NodeJS.EventEmitter = process;
  emitter.on(sig, listener);
}

const heraListeners = new WeakSet<ProcessSignalListener>();

/** `onProcessSignal` for Hera's own cleanup listeners, which `hasHostListener` does not count. */
export function onHeraSignal(sig: NodeJS.Signals, listener: ProcessSignalListener): void {
  heraListeners.add(listener);
  onProcessSignal(sig, listener);
}

/**
 * `onHeraSignal` ahead of the listeners already there, so a host's `once` listener is still
 * installed, and counted, when Hera's runs.
 */
export function prependHeraSignal(sig: NodeJS.Signals, listener: ProcessSignalListener): void {
  heraListeners.add(listener);
  const emitter: NodeJS.EventEmitter = process;
  emitter.prependListener(sig, listener);
}

/** Whether a listener that did not come from `onHeraSignal` is installed for `sig`. */
export function hasHostListener(sig: NodeJS.Signals): boolean {
  return process.listeners(sig).some((listener) => !heraListeners.has(listener));
}
