import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep } from "cloudflare:workers"
import * as Cause from "effect/Cause"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Option from "effect/Option"
import type * as Schema from "effect/Schema"
import { HeraCtx } from "../../core/context/index.js"
import { sha256Hex } from "../../core/crypto/index.js"
import { HeraError } from "../../core/errors/index.js"
import { createHeraLogger } from "../../core/logger/index.js"
import { HeraSchema, RequestId } from "../../core/schema/index.js"
import { beginHooked, exitIsDefect } from "../../core/telemetry/hook.js"
import type { HeraTelemetryHook } from "../../core/telemetry/types.js"
import { writeLog } from "../queue/invocation.js"
import { safeDefectFields, sanitizeDefect } from "../worker/defect.js"
import type { WorkflowScope } from "./attempt.js"
import { failureCode, failureText, isEngineAbort } from "./errors.js"
import { checkWorkflowValue } from "./limits.js"
import { makeWorkflowStep } from "./step.js"
import type { HeraWorkflowClass, HeraWorkflowDecoded, HeraWorkflowSpec } from "./types.js"

/** One request id per instance, the same on every replay, so all its log lines share one. */
async function instanceRequestId(event: WorkflowEvent<unknown>): Promise<RequestId> {
  const digest = await sha256Hex(`${event.workflowName}/${event.instanceId}`)
  return RequestId.make(`req_${digest.slice(0, 26).toUpperCase()}`)
}

function decodeTrigger<S extends Schema.Top | undefined>(
  schema: S | undefined,
  payload: unknown
): Effect.Effect<HeraWorkflowDecoded<S>, HeraError> {
  if (checkWorkflowValue(payload) === "too_large") {
    return Effect.fail(HeraError.payloadTooLarge("The workflow payload is over 1 MiB"))
  }
  if (schema === undefined) return Effect.succeed(payload as HeraWorkflowDecoded<S>)
  return Effect.mapError(
    HeraSchema.decodeUnknownEffect(schema as unknown as Schema.Codec<HeraWorkflowDecoded<S>>)(payload),
    (error) => HeraError.fromSchemaError(error, "The workflow payload does not match its schema")
  )
}

async function runWorkflow<Env, S extends Schema.Top | undefined, A>(
  spec: HeraWorkflowSpec<Env, S, A>,
  env: Env,
  ctx: ExecutionContext,
  event: Readonly<WorkflowEvent<unknown>>,
  native: WorkflowStep
): Promise<A> {
  const service = spec.service ?? spec.name
  const telemetry = typeof spec.telemetry === "function" ? spec.telemetry(env) : spec.telemetry
  const hook: HeraTelemetryHook | undefined =
    telemetry === undefined ? undefined : { telemetry, waitUntil: (promise) => ctx.waitUntil(promise) }
  const { instanceId, timestamp } = event
  const requestId = await instanceRequestId(event)
  const logger = (spec.logger ?? createHeraLogger({ service })).child({ request_id: requestId })
  const scope: WorkflowScope = { workflow: spec.name, instanceId, logger, telemetry: hook }

  const program = Effect.flatMap(decodeTrigger(spec.payload, event.payload), (payload) =>
    spec.run({ payload, instanceId, timestamp }, makeWorkflowStep(scope, native), env)
  ).pipe(
    Effect.withSpan(spec.name, { attributes: { "workflow.instance_id": instanceId } }),
    Effect.provide(HeraCtx.layer({ requestId, actorId: Option.none(), orgId: Option.none(), service, logger }))
  )

  const invocation = beginHooked(hook, { name: spec.name, source: "internal" })
  // hera-allow: raw-effect-run
  const exit = await Effect.runPromiseExit(invocation.provide(program))
  try {
    if (Exit.isSuccess(exit)) return exit.value
    const fields = { workflow: spec.name, instance_id: instanceId }
    const failure = Cause.findErrorOption(exit.cause)
    if (Option.isSome(failure)) {
      await writeLog(invocation, logger, "error", "hera.workflow.failed", { ...fields, code: failureCode(failure.value) })
      // `run` is never retried, so the plain error ends the instance; the platform would replace a
      // `NonRetryableError`'s text with its own.
      throw new Error(failureText(failure.value))
    }
    const defect = Cause.squash(exit.cause)
    if (isEngineAbort(defect)) throw defect
    await writeLog(invocation, logger, "error", "hera.workflow.defect", { ...fields, ...safeDefectFields(defect) })
    throw sanitizeDefect(defect)
  } finally {
    invocation.end({ defect: exitIsDefect(exit) })
  }
}

/**
 * Builds the class of a Cloudflare Workflow whose `run` and steps are Effects:
 * `export class Order extends Hera.workflow<Env>()({ name, payload, run }) {}`.
 *
 * Hera refuses what production refuses and a local run lets through (a result or payload over 1 MiB,
 * a malformed event type), ends a step at its first permanent failure, and stores no defect text.
 */
export function workflow<Env = unknown>() {
  return <S extends Schema.Top | undefined = undefined, A = unknown>(
    spec: HeraWorkflowSpec<Env, S, A>
  ): HeraWorkflowClass<Env> =>
    class extends WorkflowEntrypoint<Env, unknown> {
      override run(event: Readonly<WorkflowEvent<unknown>>, step: WorkflowStep): Promise<unknown> {
        return runWorkflow(spec, this.env, this.ctx, event, step)
      }
    }
}
