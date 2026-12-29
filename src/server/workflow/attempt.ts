import { NonRetryableError } from "cloudflare:workflows"
import * as Cause from "effect/Cause"
import type * as Context from "effect/Context"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Option from "effect/Option"
import type { HeraLogger } from "../../core/logger/index.js"
import { beginHooked, exitIsDefect } from "../../core/telemetry/hook.js"
import type { HeraTelemetryHook } from "../../core/telemetry/types.js"
import { writeLog } from "../queue/invocation.js"
import { safeDefectFields } from "../worker/defect.js"
import { encodeFailure, failureCode, failureText, type HeraWorkflowFailure, isPermanent } from "./errors.js"
import { checkWorkflowValue } from "./limits.js"

/** What every attempt of one instance shares. */
export interface WorkflowScope {
  readonly workflow: string
  readonly instanceId: string
  readonly logger: HeraLogger
  readonly telemetry: HeraTelemetryHook | undefined
}

export interface WorkflowAttempt {
  readonly step: string
  readonly attempt: number
  readonly kind: "step" | "rollback"
}

/** The error to throw when the platform cannot store `value`. Another attempt would not make it fit. */
function refuseResult(step: string, value: unknown): NonRetryableError | undefined {
  if (value instanceof ReadableStream) return undefined
  switch (checkWorkflowValue(value)) {
    case "ok":
      return undefined
    case "too_large":
      return new NonRetryableError(encodeFailure("payload_too_large", `The result of step "${step}" is over 1 MiB`))
    case "unserializable":
      return new NonRetryableError(
        encodeFailure("workflow_result_unserializable", `The result of step "${step}" is not plain data`)
      )
  }
}

/**
 * Runs one attempt for the platform, which decides on a retry from what this throws: a
 * `NonRetryableError` ends the step, any other error is retried under the step's config. The thrown
 * text is a code and its public message, never a defect's own text, because the platform stores it.
 *
 * `NonRetryableError` takes a second argument, a name. It must stay unset: the platform recognises
 * the error by its default name, and retries one that has another.
 */
export async function runAttempt<A, R>(
  scope: WorkflowScope,
  at: WorkflowAttempt,
  context: Context.Context<R>,
  effect: Effect.Effect<A, HeraWorkflowFailure, R>
): Promise<A> {
  const invocation = beginHooked(scope.telemetry, { name: `${scope.workflow}.${at.kind}`, source: "internal" })
  const fields = { workflow: scope.workflow, instance_id: scope.instanceId, ...at }
  const program = Effect.withSpan(effect, `${scope.workflow}.${at.kind}`, {
    attributes: { "workflow.step": at.step, "workflow.attempt": at.attempt, "workflow.instance_id": scope.instanceId },
    root: true,
  })
  // hera-allow: raw-effect-run
  const exit = await Effect.runPromiseExitWith(context)(invocation.provide(program))

  const settle = async (): Promise<A> => {
    if (Exit.isSuccess(exit)) {
      const refusal = refuseResult(at.step, exit.value)
      if (refusal === undefined) return exit.value
      await writeLog(invocation, scope.logger, "error", "hera.workflow.result_refused", fields)
      throw refusal
    }
    const failure = Cause.findErrorOption(exit.cause)
    if (Option.isSome(failure)) {
      const permanent = isPermanent(failure.value)
      await writeLog(invocation, scope.logger, "warn", "hera.workflow.attempt_failed", {
        ...fields,
        code: failureCode(failure.value),
        permanent,
      })
      const message = failureText(failure.value)
      throw permanent ? new NonRetryableError(message) : new Error(message)
    }
    await writeLog(invocation, scope.logger, "error", "hera.workflow.attempt_defect", {
      ...fields,
      ...safeDefectFields(Cause.squash(exit.cause)),
    })
    throw new Error(encodeFailure("workflow_defect", "The attempt failed unexpectedly; details are in the scrubbed log record"))
  }
  try {
    return await settle()
  } finally {
    invocation.end({ defect: exitIsDefect(exit) })
  }
}
