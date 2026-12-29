import * as Schema from "effect/Schema"
import { type AnyHeraDefinedError, HeraError } from "../../core/errors/index.js"

/** What a step body, its rollback or `run` may fail with. */
export type HeraWorkflowFailure = HeraError | AnyHeraDefinedError

/**
 * Marks `error` permanent whatever its status, by setting `fields.retryable` to `false`: the step
 * makes no further attempt. `yield* Hera.nonRetryable(HeraError.badGateway())`, or
 * `Effect.mapError(Hera.nonRetryable)`. A 4xx refusal other than 429 is permanent without it.
 */
export function nonRetryable(error: HeraWorkflowFailure): HeraError {
  const { code, fields, httpStatus, issues, publicMessage, requestId, retryAfter } = HeraError.is(error)
    ? error
    : error.toHeraError()
  return new HeraError({
    code,
    httpStatus,
    publicMessage,
    requestId,
    retryAfter,
    issues,
    fields: { ...fields, retryable: false },
    cause: error,
  })
}

/**
 * A step that failed for good, as `run` sees it. Between a step and `run` the platform keeps only an
 * error's message, so `reason` and `detail` are what survives, live and on a replay alike. `reason`
 * is the code the step's own error carried, or one of Hera's: `payload_too_large`, `invalid_request`,
 * `workflow_event_type_invalid`, `workflow_result_unserializable`, `workflow_timeout`,
 * `workflow_defect`, `workflow_step_failed`.
 */
export const HeraWorkflowStepError = HeraError.define("HeraWorkflowStepError", {
  code: "internal_error",
  publicMessage: "Workflow step failed",
  fields: { step: Schema.String, reason: Schema.String, detail: Schema.String },
})
export type HeraWorkflowStepError = InstanceType<typeof HeraWorkflowStepError>

/**
 * `fields.retryable` decides when it is set. Otherwise a rate limit or a 5xx may pass on a later
 * attempt, and any other refusal will not.
 */
export function isPermanent(failure: HeraWorkflowFailure): boolean {
  const fields = HeraError.is(failure) ? failure.fields : failure.definedFields
  const retryable = fields?.["retryable"]
  if (typeof retryable === "boolean") return !retryable
  return failure.httpStatus < 500 && failure.httpStatus !== 429
}

/** The code a failure is known by: a step error's own reason, else the error's code. */
export function failureCode(failure: HeraWorkflowFailure): string {
  return HeraWorkflowStepError.is(failure) ? failure.reason : failure.code
}

/** The one form in which a code and its public text cross the platform. */
export function encodeFailure(code: string, publicText: string): string {
  return `[${code}] ${publicText}`
}

/** `failure` as the platform may store it: its code and public text, never its cause. */
export function failureText(failure: HeraWorkflowFailure): string {
  return encodeFailure(failureCode(failure), HeraWorkflowStepError.is(failure) ? failure.detail : failure.publicMessage)
}

const ENCODED = /^(?:NonRetryableError: )?\[([a-z][a-z0-9_]*)\] ([\s\S]*)$/u
const TIMED_OUT = /\btimed out\b/u
const ENGINE_ABORT = /^Aborting engine:/u

function messageOf(rejection: unknown): string {
  return rejection instanceof Error ? rejection.message : String(rejection)
}

/**
 * True when the engine is stopping this run (a pause, restart or terminate), not failing the step.
 * It reads the reason back from what `run` throws, so the rejection must leave `run` as it came.
 */
export function isEngineAbort(rejection: unknown): boolean {
  return ENGINE_ABORT.test(messageOf(rejection))
}

/** The step error a rejection stands for: the code its message carries, else a timeout or a plain failure. */
export function decodeRejection(step: string, rejection: unknown): HeraWorkflowStepError {
  const message = messageOf(rejection)
  const encoded = ENCODED.exec(message)
  if (encoded !== null) {
    return new HeraWorkflowStepError({ step, reason: encoded[1]!, detail: encoded[2]! })
  }
  return new HeraWorkflowStepError({
    step,
    reason: TIMED_OUT.test(message) ? "workflow_timeout" : "workflow_step_failed",
    detail: message,
  })
}
