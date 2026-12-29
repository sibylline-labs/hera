import {
  REDACTED_FIELD,
  SECRET_FIELD_KEY,
  UNREADABLE_FIELD,
} from "./field-rules.js"
import { FieldGraph } from "./mask-nested.js"

export { SECRET_FIELD_KEY } from "./field-rules.js"

export const RESERVED_ENVELOPE_KEYS = new Set([
  "type",
  "title",
  "detail",
  "instance",
  "_tag",
  "ok",
  "error",
  "code",
  "status",
  "httpStatus",
  "message",
  "publicMessage",
  "request_id",
  "requestId",
  "retry_after",
  "retryAfter",
  "issues",
  "fields",
  "cause",
  "stack",
  "name",
])

/** Never fields of an error: the envelope has its own, and a cause or stack stays in process. */
const DROPPED_FIELDS = new Set([
  "_tag",
  "cause",
  "stack",
  "message",
  "publicMessage",
])

/**
 * The one rule for what an error's `fields` may carry onto a wire (RPC envelope and problem+json).
 * Masks every member whose name `SECRET_FIELD_KEY` matches, at any depth of records, arrays, `Map`s,
 * `Set`s and `toJSON()` answers; below the top level a bare `key` or `keys` is left alone. At the top
 * level it also drops the reserved names, `Error` instances, functions and symbols. It never throws:
 * a member that cannot be read is `"[UNREADABLE]"`, and one too deep or too large `"[TRUNCATED]"`.
 */
export function sanitizeErrorFields(
  raw: Readonly<Record<string, unknown>> | undefined
): Readonly<Record<string, unknown>> | undefined {
  if (raw === undefined) {
    return undefined
  }
  const out: Record<string, unknown> = {}
  const graph = new FieldGraph(raw, out)
  for (const name of ownNames(raw)) {
    if (DROPPED_FIELDS.has(name)) {
      continue
    }
    const value = SECRET_FIELD_KEY.test(name)
      ? REDACTED_FIELD
      : readField(raw, name)
    if (value !== undefined && typeof value !== "symbol") {
      graph.add(name, value)
    }
  }
  graph.finish()
  return Object.keys(out).length > 0 ? out : undefined
}

function ownNames(raw: object): ReadonlyArray<string> {
  try {
    return Object.keys(raw)
  } catch {
    return []
  }
}

function readField(
  raw: Readonly<Record<string, unknown>>,
  name: string
): unknown {
  try {
    return raw[name]
  } catch {
    return UNREADABLE_FIELD
  }
}
