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
