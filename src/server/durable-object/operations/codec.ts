import * as Schema from "effect/Schema"
import { HeraSchema, HeraSchemaError } from "../../../core/schema/index.js"
import { HeraOperationError, HeraOperationFatalError, type HeraOperationSchema } from "./types.js"

/** The value-stripped issues of a schema failure; never the value itself. */
function schemaReason(what: string, err: unknown): string {
  return err instanceof HeraSchemaError ? `${what}: ${err.message}` : `${what}: not valid JSON for its schema`
}

/** Reads stored JSON through `schema`; throws `HeraOperationError` when it no longer fits. */
export function decodeStored<A>(operation: string, what: string, schema: HeraOperationSchema<A>, json: string): A {
  try {
    return HeraSchema.decodeUnknownSync(Schema.toCodecJson(schema))(JSON.parse(json)) as A
  } catch (err) {
    throw new HeraOperationError({ operation, reason: schemaReason(what, err) })
  }
}

/**
 * Writes a handler's or a step's value as JSON. A value its own schema refuses throws
 * `HeraOperationFatalError`: the work behind it has run, and running it again would not store it.
 */
export function encodeForStorage<A>(what: string, schema: HeraOperationSchema<A>, value: A): string {
  try {
    return JSON.stringify(HeraSchema.encodeSync(Schema.toCodecJson(schema), value) ?? null)
  } catch (err) {
    throw new HeraOperationFatalError({ reason: schemaReason(what, err) })
  }
}
