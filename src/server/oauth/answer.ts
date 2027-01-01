/** Builds every RPC method of the two objects: the object is of the right kind, and its input is decoded. */
import * as Effect from "effect/Effect"
import type * as Schema from "effect/Schema"
import { rpcMethod } from "../rpc/method.js"
import type { HeraLogger } from "../../core/logger/index.js"
import type { HeraRpcInvokeMeta, HeraRpcResult } from "../rpc/types.js"
import { ClientAccessCodes } from "./codes.js"

export interface AnsweringObject {
  readonly key: string
  readonly service: string
  readonly logger: HeraLogger
}

/** A refusal is the caller's to read. What is not one is logged here by its class name alone. */
const isRefusal = (error: unknown): boolean =>
  typeof error === "object" && error !== null && "httpStatus" in error && Number(error.httpStatus) < 500
const nameOf = (error: unknown): string => (error instanceof Error ? error.name : typeof error)

/** The kind an object is named for: what stands before the first colon. */
export const kindOf = (key: string): string => key.slice(0, key.indexOf(":"))
/** The object's name without its kind. */
export const idOf = (key: string): string => key.slice(key.indexOf(":") + 1)

export interface AnswerSpec<A, I, Output> {
  readonly name: string
  /** One class serves several kinds of object, and each method is for one of them. */
  readonly kind: string
  readonly input: Schema.Codec<A, I>
  readonly handler: (input: A) => Effect.Effect<Output, unknown>
}

export function answer<A, I, Output>(
  object: AnsweringObject,
  spec: AnswerSpec<A, I, Output>,
  input: I,
  meta: HeraRpcInvokeMeta | undefined
): Promise<HeraRpcResult<Output>> {
  const failed = (error: unknown) =>
    isRefusal(error) ? Effect.void : object.logger.error("oauth.failed", { operation: spec.name, error_name: nameOf(error) })
  const method: (input: I, meta?: HeraRpcInvokeMeta) => Promise<HeraRpcResult<Output>> = rpcMethod(spec.name, {
    service: object.service,
    input: spec.input,
    handler: (decoded: A): Effect.Effect<Output, unknown> =>
      (kindOf(object.key) === spec.kind ? spec.handler(decoded) : Effect.fail(ClientAccessCodes.make("wrong_object"))).pipe(
        Effect.tapError(failed),
        Effect.tapDefect(failed)
      ),
  })
  return method(input, meta)
}
