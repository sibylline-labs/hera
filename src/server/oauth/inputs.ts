/** The shapes both objects take. Every input is closed and bounded. */
import * as Option from "effect/Option"
import * as Schema from "effect/Schema"
import { HeraSchema } from "../../core/schema/index.js"
import type { HeraKeyCodec } from "../durable-object/key-codec.js"

/** An id as it stands in an object's name: printable ASCII, no space. */
const NAME = "[\\x21-\\x7e]{1,512}"
export const Id = Schema.String.check(Schema.isPattern(new RegExp(`^${NAME}$`, "u")))
/** SHA-256 as `sha256Hex` writes it. A code, a token or a `jti` arrives here only as its hash. */
export const Hash = Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/u))

export const Nothing = HeraSchema.closedStruct({})
export const ByClient = HeraSchema.closedStruct({ clientId: Id })
export type Nothing = Readonly<Record<string, never>>

export const ID_IN_NAME = NAME
/** A key codec that takes the names `pattern` matches whole, and refuses every other. */
export const keyMatching = (pattern: string): HeraKeyCodec<string> => {
  const whole = new RegExp(`^(?:${pattern})$`, "u")
  return (name) => (name !== undefined && whole.test(name) ? Option.some(name) : Option.none())
}
