import * as Redacted from "effect/Redacted"

/**
 * Cloudflare's cap on a non-stream step result and on an event payload: 1 MiB.
 * @see https://developers.cloudflare.com/workflows/reference/limits/
 */
export const WORKFLOW_MAX_BYTES = 1_048_576

/** Cloudflare's cap on the length of an event `type`. */
export const WORKFLOW_MAX_EVENT_TYPE_LENGTH = 100

/** The grammar Cloudflare holds an event `type` to: no `.`, `:` or space, and no leading `-`. */
export const WORKFLOW_EVENT_TYPE_PATTERN = /^[a-zA-Z0-9_][a-zA-Z0-9-_]*$/

export function isWorkflowEventType(type: string): boolean {
  return type.length <= WORKFLOW_MAX_EVENT_TYPE_LENGTH && WORKFLOW_EVENT_TYPE_PATTERN.test(type)
}

export type WorkflowValueCheck = "ok" | "too_large" | "unserializable"

/** What a value, key or reference costs beside its content. */
const SLOT_BYTES = 2

/** The larger of a string's UTF-8 and stored sizes: one character over U+00FF stores all in UTF-16. */
function stringBytes(text: string): number {
  // Every string takes at least a byte per character, so a longer one needs no scan.
  if (text.length > WORKFLOW_MAX_BYTES) return text.length
  let utf8 = 0
  let wide = false
  for (let i = 0; i < text.length; i += 1) {
    const unit = text.charCodeAt(i)
    if (unit > 0xff) wide = true
    // A surrogate is half of a 4-byte character.
    utf8 += unit < 0x80 ? 1 : unit < 0x800 || (unit >= 0xd800 && unit <= 0xdfff) ? 2 : 3
  }
  return SLOT_BYTES + Math.max(utf8, wide ? text.length * 2 : text.length)
}

function numberBytes(value: number): number {
  return Number.isInteger(value) && Math.abs(value) < 2 ** 30 ? String(value).length + 1 : 9
}

function isPlainRecord(value: object): boolean {
  const prototype: unknown = Object.getPrototypeOf(value)
  return prototype === null || prototype === Object.prototype
}

/** The bytes a value holds itself, and the values it contains; `undefined` when it cannot be stored whole. */
function measureOne(value: unknown): { readonly bytes: number; readonly children?: Iterable<unknown> } | undefined {
  switch (typeof value) {
    case "undefined":
    case "boolean":
      return { bytes: SLOT_BYTES }
    case "number":
      return { bytes: numberBytes(value) }
    case "bigint":
      return { bytes: SLOT_BYTES + value.toString(16).length }
    case "string":
      return { bytes: stringBytes(value) }
    case "function":
    case "symbol":
      return undefined
  }
  if (value === null) return { bytes: SLOT_BYTES }
  if (Redacted.isRedacted(value) || value instanceof Error) return undefined
  if (value instanceof Date) return { bytes: 9 }
  if (value instanceof RegExp) return { bytes: SLOT_BYTES + stringBytes(value.source) }
  if (value instanceof ArrayBuffer) return { bytes: SLOT_BYTES + value.byteLength }
  // Structured clone stores the whole buffer behind a view, however small the view is.
  if (ArrayBuffer.isView(value)) return { bytes: SLOT_BYTES + value.buffer.byteLength }
  if (Array.isArray(value)) return { bytes: SLOT_BYTES, children: value }
  if (value instanceof Map) return { bytes: SLOT_BYTES, children: [...value.keys(), ...value.values()] }
  if (value instanceof Set) return { bytes: SLOT_BYTES, children: value }
  if (typeof value !== "object" || !isPlainRecord(value)) return undefined
  return { bytes: SLOT_BYTES, children: [...Object.keys(value), ...Object.values(value)] }
}

/**
 * Whether the platform can store `value` whole. The size is an estimate that errs high, so a value
 * just under the cap may be refused and one over it never passes. `"unserializable"` is a value that
 * structured clone would drop or strip: a function, an `Error`, a `Redacted` or a class instance,
 * itself or anywhere inside.
 */
export function checkWorkflowValue(value: unknown): WorkflowValueCheck {
  const pending: Array<Iterator<unknown>> = [[value][Symbol.iterator]()]
  const seen = new Set<object>()
  let total = 0
  while (pending.length > 0) {
    const next = pending[pending.length - 1]!.next()
    if (next.done === true) {
      pending.pop()
      continue
    }
    const item = next.value
    if (typeof item === "object" && item !== null) {
      if (seen.has(item)) {
        total += SLOT_BYTES
        continue
      }
      seen.add(item)
    }
    const measured = measureOne(item)
    if (measured === undefined) return "unserializable"
    total += measured.bytes
    if (total > WORKFLOW_MAX_BYTES) return "too_large"
    if (measured.children !== undefined) pending.push(measured.children[Symbol.iterator]())
  }
  return "ok"
}
