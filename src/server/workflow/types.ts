import type {
  WorkflowEntrypoint,
  WorkflowSleepDuration,
  WorkflowStepConfig,
  WorkflowStepContext,
  WorkflowStepRollbackConfig,
  WorkflowTimeoutDuration,
} from "cloudflare:workers"
import type * as Effect from "effect/Effect"
import type * as Schema from "effect/Schema"
import type { HeraCtx, HeraPublicCtx } from "../../core/context/index.js"
import type { HeraLogger, HeraLoggerService } from "../../core/logger/index.js"
import type { HeraTelemetry } from "../../core/telemetry/types.js"
import type { HeraWorkflowFailure, HeraWorkflowStepError } from "./errors.js"

export type HeraWorkflowDecoded<S extends Schema.Top | undefined> = [S] extends [Schema.Top] ? S["Type"] : unknown

/** What triggered the instance. The same on every replay. */
export interface HeraWorkflowEvent<P> {
  readonly payload: P
  readonly instanceId: string
  readonly timestamp: Date
}

export interface HeraWorkflowRollback<A> {
  /** The step's result, or `undefined` when the step failed or had not finished. */
  readonly output: A | undefined
  /** The failure that ended the instance. */
  readonly error: HeraWorkflowStepError
}

export interface HeraWorkflowStepOptions<A, R> {
  /** Cloudflare's own retry, timeout and sensitivity settings, passed through. */
  readonly config?: WorkflowStepConfig | undefined
  /**
   * Undoes the step when the instance fails. It also runs for a step that failed or was still
   * running, so it must work without `output`.
   */
  readonly rollback?: ((failed: HeraWorkflowRollback<A>) => Effect.Effect<void, HeraWorkflowFailure, R>) | undefined
  readonly rollbackConfig?: WorkflowStepRollbackConfig | undefined
}

export interface HeraWorkflowWaitOptions<S extends Schema.Top | undefined> {
  /** Letters, digits, `-` and `_`, at most 100 characters, not starting with `-`. */
  readonly type: string
  /** Cloudflare's default is 24 hours. */
  readonly timeout?: WorkflowTimeoutDuration | number | undefined
  /** Decodes the payload. Omitted: the payload is `unknown`. */
  readonly schema?: S
}

/**
 * The durable steps of one run. `run` replays from the top after every sleep, wait or eviction, and a
 * finished step answers its stored result, so work with an effect outside `run` belongs in `do`.
 */
export interface HeraWorkflowStep {
  /**
   * Runs `body` until it succeeds, fails for good or uses up its retries, and stores the result. The
   * result must be plain data of at most 1 MiB, or a `ReadableStream` of bytes.
   */
  readonly do: <A, R = never, R2 = never>(
    name: string,
    body: (ctx: WorkflowStepContext) => Effect.Effect<A, HeraWorkflowFailure, R>,
    options?: HeraWorkflowStepOptions<NoInfer<A>, R2>
  ) => Effect.Effect<A, HeraWorkflowStepError, R | R2>
  readonly sleep: (name: string, duration: WorkflowSleepDuration) => Effect.Effect<void, HeraWorkflowStepError>
  readonly sleepUntil: (name: string, at: Date | number) => Effect.Effect<void, HeraWorkflowStepError>
  /** Waits for an event sent with the same `type`; one sent earlier is kept until now. */
  readonly waitForEvent: <S extends Schema.Top | undefined = undefined>(
    name: string,
    options: HeraWorkflowWaitOptions<S>
  ) => Effect.Effect<
    { readonly payload: HeraWorkflowDecoded<S>; readonly timestamp: Date },
    HeraWorkflowStepError
  >
}

export interface HeraWorkflowSpec<Env, S extends Schema.Top | undefined, A> {
  /** The workflow's name: its span, and its `HeraCtx.service` unless `service` is set. */
  readonly name: string
  readonly service?: string | undefined
  /** Decodes the trigger payload. Omitted: the payload is `unknown`. */
  readonly payload?: S
  /** Defaults to `createHeraLogger({ service })`. */
  readonly logger?: HeraLogger | undefined
  /** Exports the run, and each step attempt on its own: a run that sleeps may never end in this isolate. */
  readonly telemetry?: HeraTelemetry | ((env: Env) => HeraTelemetry | undefined) | undefined
  readonly run: (
    event: HeraWorkflowEvent<HeraWorkflowDecoded<NoInfer<S>>>,
    step: HeraWorkflowStep,
    env: Env
  ) => Effect.Effect<A, HeraWorkflowFailure, HeraCtx | HeraPublicCtx | HeraLoggerService>
}

/** The class to extend and export. `run` sits on its prototype, where the platform calls it. */
export type HeraWorkflowClass<Env> = new (ctx: ExecutionContext, env: Env) => WorkflowEntrypoint<Env, unknown>
