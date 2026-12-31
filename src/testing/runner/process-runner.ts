import * as Effect from "effect/Effect";
import type { ErisError } from "../../cli/errors/eris-error.js";
import { startCallbackFailed } from "../../cli/process/start-callback.js";
import type {
  DetachedResult,
  DetachedSpec,
  InteractiveResult,
  InteractiveSpec,
  RunResult,
  RunSpec,
  RunnerShape,
} from "../../cli/process/types.js";

/** The pid every fake child answers, and `onStart` receives. */
const FAKE_PID = 4_242;

/** A scripted answer: the fields the test cares about, over the mode's defaults, or an `ErisError`. */
export type HeraTestRunnerAnswer<A> = Effect.Effect<Partial<A>, ErisError>;

export interface HeraTestRunnerSpec {
  /** Default: exit code 0 with no output. */
  readonly run?: ((spec: RunSpec) => HeraTestRunnerAnswer<RunResult>) | undefined;
  /** Default: started, with a made-up pid. */
  readonly spawnDetached?:
    | ((spec: DetachedSpec) => HeraTestRunnerAnswer<DetachedResult>)
    | undefined;
  /** Default: exit code 0. */
  readonly runInteractive?:
    | ((spec: InteractiveSpec) => HeraTestRunnerAnswer<InteractiveResult>)
    | undefined;
}

/** `HeraTest.runner(spec)`: a `RunnerShape` that starts no process, plus one call log per mode. */
export interface HeraTestRunner {
  /** Provide it with `Runner.layer(fake.runner)`. */
  readonly runner: RunnerShape;
  readonly runs: ReadonlyArray<RunSpec>;
  readonly detached: ReadonlyArray<DetachedSpec>;
  readonly interactive: ReadonlyArray<InteractiveSpec>;
}

function recorded<S, A extends object>(
  calls: S[],
  script: ((spec: S) => HeraTestRunnerAnswer<A>) | undefined,
  defaults: A,
): (spec: S) => Effect.Effect<A, ErisError> {
  return (spec) =>
    Effect.suspend(() => {
      calls.push(spec);
      if (script === undefined) return Effect.succeed(defaults);
      return Effect.map(script(spec), (answer): A => ({ ...defaults, ...answer }));
    });
}

/**
 * An in-memory `Runner` implementation. It records every spec it is given and starts nothing, so a
 * test can assert that a child was started detached, and not awaited, without spawning one.
 */
export function makeTestRunner(spec: HeraTestRunnerSpec = {}): HeraTestRunner {
  const runs: RunSpec[] = [];
  const detached: DetachedSpec[] = [];
  const interactive: InteractiveSpec[] = [];
  const answerInteractive = recorded(interactive, spec.runInteractive, { exitCode: 0 });
  const run = recorded<RunSpec, RunResult>(runs, spec.run, {
    exitCode: 0,
    stdout: "",
    stderr: "",
    timedOut: false,
  });

  return {
    runner: {
      run,
      runPromise: (runSpec) => Effect.runPromise(run(runSpec)),
      spawnDetached: recorded(detached, spec.spawnDetached, { pid: FAKE_PID }),
      runInteractive: (interactiveSpec) =>
        Effect.suspend(() => {
          try {
            interactiveSpec.onStart?.(FAKE_PID);
          } catch {
            interactive.push(interactiveSpec);
            return Effect.fail(startCallbackFailed());
          }
          return answerInteractive(interactiveSpec);
        }),
    },
    runs,
    detached,
    interactive,
  };
}
