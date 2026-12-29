import {
  isNestedSecretName,
  REDACTED_FIELD,
  SECRET_FIELD_KEY,
  setOwn,
  TRUNCATED_FIELD,
} from "./field-rules.js"
import { RESERVED_ENVELOPE_KEYS } from "./sanitizers.js"
import type { HeraProblemDetails } from "./types.js"

const CIRCULAR_FIELD = "[Circular]"
/** A value shared at every level of a small graph is written once per path, so the output is bounded. */
const MAX_WRITTEN_MEMBERS = 500_000

/**
 * A `JSON.stringify` replacer. It sees each value once, after its `toJSON`, as it is written, so the
 * name rule holds even for a value that changed after the error was built.
 */
function makeProblemReplacer() {
  const path: Array<unknown> = []
  const open = new Set<unknown>()
  let written = 0
  return function (this: unknown, name: string, value: unknown): unknown {
    written += 1
    if (written > MAX_WRITTEN_MEMBERS) {
      throw new RangeError("problem body too large")
    }
    if (isNestedSecretName(name) && value !== undefined) {
      return REDACTED_FIELD
    }
    if (typeof value === "bigint" || value instanceof BigInt) {
      return String(value)
    }
    if (typeof value !== "object" || value === null) {
      return value
    }
    // `JSON.stringify` lists every index before it asks about the first one.
    if (listLength(value) > MAX_WRITTEN_MEMBERS) {
      return TRUNCATED_FIELD
    }
    // `this` holds the member: whatever was opened after it is finished.
    while (path.length > 0 && path[path.length - 1] !== this) {
      open.delete(path.pop())
    }
    if (open.has(value)) {
      return CIRCULAR_FIELD
    }
    path.push(value)
    open.add(value)
    return value
  }
}

function listLength(value: object): number {
  if (Array.isArray(value)) {
    return value.length
  }
  return ArrayBuffer.isView(value) ? value.byteLength : 0
}

/** The problem with `fields` under the top-level name rule, and each field spread beside it. */
function toBody(problem: HeraProblemDetails): object {
  if (problem.fields === undefined) {
    return problem
  }
  const fields = {}
  const extras = {}
  for (const [name, value] of Object.entries(problem.fields)) {
    const shown = SECRET_FIELD_KEY.test(name) ? REDACTED_FIELD : value
    setOwn(fields, name, shown)
    if (!RESERVED_ENVELOPE_KEYS.has(name)) {
      setOwn(extras, name, shown)
    }
  }
  return { ...problem, fields, ...extras }
}

/**
 * Writes a problem+json body, each field in `fields` and at the top level. When a field value still
 * cannot be written, the body goes out without fields and `issues`: the caller keeps the code.
 */
export function stringifyProblem(problem: HeraProblemDetails): string {
  try {
    return JSON.stringify(toBody(problem), makeProblemReplacer())
  } catch {
    const { fields: _fields, issues: _issues, ...closed } = problem
    return JSON.stringify(closed)
  }
}
