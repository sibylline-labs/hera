import type * as Effect from "effect/Effect";
import type { ErisError } from "../errors/eris-error.js";

export interface RunSpec {
  readonly cmd: string;
  readonly args?: ReadonlyArray<string> | undefined;
  readonly cwd?: string | undefined;
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
  readonly stdin?: string | Uint8Array | undefined;
  readonly timeoutMs?: number | undefined;
  readonly killGraceMs?: number | undefined;
  readonly streamStderr?: boolean | ((chunk: string) => void) | undefined;
  readonly streamStdout?: boolean | ((chunk: string) => void) | undefined;
}

export interface RunResult {
  /**
   * The child's exit code, or `128 + n` when signal `n` ended it. 124 after a timeout, 130 after an
   * interrupt, 127 when the command could not be started.
   */
  readonly exitCode: number;
  /** The signal that ended the child. Absent after a timeout or an interrupt, which send their own. */
  readonly signal?: string | undefined;
  readonly stdout: string;
  readonly stderr: string;
  readonly timedOut: boolean;
  readonly escalated?: boolean | undefined;
  readonly pid?: number | undefined;
}

/** A child that is started and left alone, so it takes no stdin, deadline or stream option. */
export type DetachedSpec = Pick<RunSpec, "cmd" | "args" | "cwd" | "env">;

export interface DetachedResult {
  readonly pid: number;
}

/** A child that owns the terminal. `killGraceMs` applies only when this process has to stop it. */
export interface InteractiveSpec
  extends Pick<RunSpec, "cmd" | "args" | "cwd" | "env" | "killGraceMs"> {
  /**
   * Starts the child in a session and process group of its own, so that stopping it also ends the
   * descendants whose parent has exited. It keeps this process's stdio, terminal included, and this
   * process passes Ctrl-C and Ctrl-\ on to the group. The child cannot open `/dev/tty`, and Ctrl-Z
   * and window-size changes do not reach it: leave it off for a login, an editor or a TUI. No effect
   * on Windows. Default false.
   */
  readonly ownGroup?: boolean | undefined;
  /**
   * Called once, with the child's pid, as soon as the child has started and before it ends: the pid
   * of the group leader under `ownGroup`. Never called for a child that cannot be started. It runs
   * on the event loop that started the child, so keep it short and synchronous (an async return is
   * not awaited). When it throws, the child and its descendants are stopped, the terminal is
   * restored, and the run fails with `runner-spawn-failed`; the thrown error is not carried.
   */
  readonly onStart?: ((pid: number) => void) | undefined;
}

export interface InteractiveResult {
  /** The child's exit code, or `128 + n` when signal `n` ended it. */
  readonly exitCode: number;
  readonly signal?: string | undefined;
}

export type RunCommandOptions = RunSpec;
export type RunCommandResult = RunResult;

export interface RunnerShape {
  readonly run: (spec: RunSpec) => Effect.Effect<RunResult, ErisError>;
  readonly runPromise: (spec: RunSpec) => Promise<RunResult>;
  /**
   * Starts a child and returns once it has started. It gets its own process group and no stdio, and
   * outlives this process. Fails with `runner-spawn-failed` when it cannot be started.
   */
  readonly spawnDetached: (spec: DetachedSpec) => Effect.Effect<DetachedResult, ErisError>;
  /**
   * Hands a child the terminal, waits for it, and restores the terminal however it ends. Fails with
   * `runner-spawn-failed` when it cannot be started.
   */
  readonly runInteractive: (spec: InteractiveSpec) => Effect.Effect<InteractiveResult, ErisError>;
}
