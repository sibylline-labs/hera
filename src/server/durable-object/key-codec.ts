import * as Option from "effect/Option"
import * as Result from "effect/Result"
import * as Schema from "effect/Schema"
import { HeraError } from "../../core/errors/index.js"

/** Fail-closed error when a `KeyedDurableObject`'s `ctx.id.name` is missing or its key codec refuses it. */
export const DurableObjectKeyError = HeraError.define("DurableObjectKeyError", {
  code: "invalid_subject",
  publicMessage: "Durable Object instance does not have a valid key",
  fields: { reason: Schema.String },
})
export type DurableObjectKeyError = InstanceType<typeof DurableObjectKeyError>

/**
 * Decodes `ctx.id.name` into an object's key. It refuses a name by answering `None`, by failing with
 * a `DurableObjectKeyError`, or by throwing one; the constructor then throws and nothing is written.
 */
export type HeraKeyCodec<Key extends string = string> = (
  rawName: string | undefined
) => Key | Option.Option<Key> | Result.Result<Key, DurableObjectKeyError>

/** The default key codec: any non-empty `ctx.id.name`; an anonymous id has no key. */
export function requireDurableObjectName(rawName: string | undefined): string {
  if (typeof rawName !== "string" || rawName.length === 0) {
    throw new DurableObjectKeyError({
      reason:
        "Durable Object ctx.id.name is missing (anonymous DO instances are not permitted for KeyedDurableObject)",
    })
  }
  return rawName
}

/** The key `codec` answers for `rawName`, or a throw; the error never quotes the name. */
export function decodeDurableObjectKey<Key extends string>(codec: HeraKeyCodec<Key>, rawName: string | undefined): Key {
  const decoded = codec(rawName)
  if (Option.isOption(decoded)) {
    if (Option.isSome(decoded)) return decoded.value
    throw new DurableObjectKeyError({ reason: "Durable Object ctx.id.name was refused by the key codec" })
  }
  if (Result.isResult(decoded)) {
    if (Result.isSuccess(decoded)) return decoded.success
    throw decoded.failure
  }
  return decoded
}
