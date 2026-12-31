/**
 * A tool's typed refusal: what a `HeraError` becomes inside a tool call, so a client reads a
 * stable `code` and `status` and the model reads `detail`.
 *
 * Invariants:
 *  - `detail` is the error's `publicMessage`, never the internal message or stack.
 *  - `help` rides only on a 401 or 403, where it tells the caller how to authenticate.
 */
import * as Schema from "effect/Schema"
import type { HeraError } from "../../core/errors/index.js"

export const ToolRefusal = Schema.Struct({
  code: Schema.String,
  status: Schema.Int,
  detail: Schema.String,
  /** Which arguments were wrong. */
  issues: Schema.optionalKey(Schema.Array(Schema.Unknown)),
  help: Schema.optionalKey(Schema.String),
})
export type ToolRefusal = typeof ToolRefusal.Type

export interface HeraMcpRefusalOptions {
  /** How to authenticate, sent with a 401 or 403 refusal. */
  readonly help?: string | undefined
}

/** `Effect.mapError(refusal())` turns a `HeraError` into the tool's failure value. */
export const refusal =
  (options?: HeraMcpRefusalOptions) =>
  (error: HeraError): ToolRefusal => ({
    code: error.code,
    status: error.httpStatus,
    detail: error.publicMessage,
    ...(options?.help !== undefined && (error.httpStatus === 401 || error.httpStatus === 403)
      ? { help: options.help }
      : {}),
  })
