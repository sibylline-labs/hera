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
  readonly exitCode: number;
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
export type InteractiveSpec = Pick<RunSpec, "cmd" | "args" | "cwd" | "env" | "killGraceMs">;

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
