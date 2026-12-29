import type { WorkflowStep, WorkflowStepConfig, WorkflowStepContext } from "cloudflare:workers"
import * as Effect from "effect/Effect"
import type * as Schema from "effect/Schema"
import { HeraSchema } from "../../core/schema/index.js"
import { runAttempt, type WorkflowScope } from "./attempt.js"
import { decodeRejection, type HeraWorkflowFailure, HeraWorkflowStepError, isEngineAbort } from "./errors.js"
import { checkWorkflowValue, isWorkflowEventType } from "./limits.js"
import type {
  HeraWorkflowDecoded,
  HeraWorkflowStep,
  HeraWorkflowStepOptions,
  HeraWorkflowWaitOptions,
} from "./types.js"

/** `WorkflowStep.do` without its compile-time result check, which `runAttempt` makes at run time. */
type NativeDo = <A>(
  name: string,
  config: WorkflowStepConfig,
  callback: (ctx: WorkflowStepContext) => Promise<A>,
  rollback?: {
    readonly rollback: (failed: {
      readonly ctx: WorkflowStepContext
      readonly error: Error
      readonly output: A | undefined
    }) => Promise<void>
    readonly rollbackConfig?: HeraWorkflowStepOptions<A, never>["rollbackConfig"]
  }
) => Promise<A>

/** A platform call as an Effect. An engine abort is a defect, so no handler in `run` can hold it back. */
function platformCall<A>(step: string, call: () => Promise<A>): Effect.Effect<A, HeraWorkflowStepError> {
  return Effect.catch(Effect.tryPromise({ try: call, catch: (rejection) => ({ rejection }) }), ({ rejection }) =>
    isEngineAbort(rejection) ? Effect.die(rejection) : Effect.fail(decodeRejection(step, rejection))
  )
}

const refuse = (step: string, reason: string, detail: string) =>
  Effect.fail(new HeraWorkflowStepError({ step, reason, detail }))

function decodePayload<S extends Schema.Top | undefined>(
  step: string,
  schema: S | undefined,
  payload: unknown
): Effect.Effect<HeraWorkflowDecoded<S>, HeraWorkflowStepError> {
  if (checkWorkflowValue(payload) === "too_large") {
    return refuse(step, "payload_too_large", `The event for step "${step}" is over 1 MiB`)
  }
  if (schema === undefined) return Effect.succeed(payload as HeraWorkflowDecoded<S>)
  return Effect.catch(
    HeraSchema.decodeUnknownEffect(schema as unknown as Schema.Codec<HeraWorkflowDecoded<S>>)(payload),
    () => refuse(step, "invalid_request", `The event for step "${step}" does not match its schema`)
  )
}

export function makeWorkflowStep(scope: WorkflowScope, native: WorkflowStep): HeraWorkflowStep {
  // Called on `native` each time: it is an RPC stub, whose methods do not survive being detached.
  const nativeDo: NativeDo = (name, config, callback, rollback) =>
    (native as unknown as { readonly do: NativeDo }).do(name, config, callback, rollback)

  const runStep = <A, R, R2>(
    name: string,
    body: (ctx: WorkflowStepContext) => Effect.Effect<A, HeraWorkflowFailure, R>,
    options: HeraWorkflowStepOptions<A, R2> = {}
  ): Effect.Effect<A, HeraWorkflowStepError, R | R2> => {
    const { rollback, rollbackConfig } = options
    return Effect.flatMap(Effect.context<R | R2>(), (context) =>
      platformCall(name, () =>
        nativeDo<A>(
          name,
          options.config ?? {},
          (ctx) =>
            runAttempt(scope, { step: name, attempt: ctx.attempt, kind: "step" }, context, Effect.suspend(() => body(ctx))),
          rollback === undefined
            ? undefined
            : {
                rollback: ({ ctx, error, output }) =>
                  runAttempt(
                    scope,
                    { step: name, attempt: ctx.attempt, kind: "rollback" },
                    context,
                    Effect.suspend(() => rollback({ output, error: decodeRejection(name, error) }))
                  ),
                ...(rollbackConfig === undefined ? {} : { rollbackConfig }),
              }
        )
      )
    )
  }

  return {
    do: runStep,
    sleep: (name, duration) => platformCall(name, () => native.sleep(name, duration)),
    sleepUntil: (name, at) => platformCall(name, () => native.sleepUntil(name, at)),
    waitForEvent: <S extends Schema.Top | undefined = undefined>(name: string, options: HeraWorkflowWaitOptions<S>) => {
      const { schema, timeout, type } = options
      if (!isWorkflowEventType(type)) {
        return refuse(
          name,
          "workflow_event_type_invalid",
          `The event type of step "${name}" must be 1 to 100 letters, digits, "-" or "_", and not start with "-"`
        )
      }
      return Effect.flatMap(
        platformCall(name, () => native.waitForEvent(name, { type, ...(timeout === undefined ? {} : { timeout }) })),
        (event) =>
          Effect.map(decodePayload(name, schema, event.payload), (payload) => ({ payload, timestamp: event.timestamp }))
      )
    },
  }
}
