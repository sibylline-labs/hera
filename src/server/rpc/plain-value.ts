import * as Redacted from "effect/Redacted"
import { setOwn } from "../../core/errors/field-rules.js"

function isOmittedWireMember(value: unknown): boolean {
  return (
    typeof value === "function" ||
    typeof value === "symbol" ||
    value instanceof Error
  )
}

function toPlainValueInternal(
  value: unknown,
  seen: Map<object, unknown>
): unknown {
  if (
    value === undefined ||
    value === null ||
    typeof value === "string" ||
    typeof value === "number" ||
    typeof value === "boolean" ||
    typeof value === "bigint"
  ) {
    return value
  }
  if (isOmittedWireMember(value)) {
    return undefined
  }
  if (Redacted.isRedacted(value)) {
    return "[REDACTED]"
  }
  if (typeof value === "object") {
    if (value instanceof Date) {
      return new Date(value.getTime())
    }
    if (value instanceof RegExp) {
      return new RegExp(value.source, value.flags)
    }
    if (value instanceof Boolean) {
      return new Boolean(value.valueOf())
    }
    if (value instanceof Number) {
      return new Number(value.valueOf())
    }
    if (value instanceof String) {
      return new String(value.valueOf())
    }
    if (value instanceof BigInt) {
      return Object(value.valueOf())
    }
    if (value instanceof Uint8Array) {
      return new Uint8Array(value)
    }
    // Structured clone carries binary values as they are; walking their entries would drop the bytes.
    if (value instanceof ArrayBuffer || ArrayBuffer.isView(value)) {
      return value
    }

    if (seen.has(value)) {
      return seen.get(value)
    }

    if (Array.isArray(value)) {
      const out = new Array<unknown>(value.length)
      seen.set(value, out)
      for (let i = 0; i < value.length; i += 1) {
        if (i in value) {
          out[i] = toPlainValueInternal(value[i], seen)
        }
      }
      return out
    }
    if (value instanceof Map) {
      const out = new Map<unknown, unknown>()
      seen.set(value, out)
      for (const [k, v] of Map.prototype.entries.call(value)) {
        if (!isOmittedWireMember(k) && !isOmittedWireMember(v)) {
          out.set(
            toPlainValueInternal(k, seen),
            toPlainValueInternal(v, seen)
          )
        }
      }
      return out
    }
    if (value instanceof Set) {
      const out = new Set<unknown>()
      seen.set(value, out)
      for (const item of Set.prototype.values.call(value)) {
        if (!isOmittedWireMember(item)) {
          out.add(toPlainValueInternal(item, seen))
        }
      }
      return out
    }

    const out: Record<string, unknown> = {}
    seen.set(value, out)
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (v !== undefined && !isOmittedWireMember(v)) {
        setOwn(out, k, toPlainValueInternal(v, seen))
      }
    }
    return out
  }
  return undefined
}

/**
 * Normalizes an arbitrary RPC value into a Structured-Clone-safe wire representation.
 *
 * Preserves structured-clone primitives (`undefined`, `null`, `string`, `number`, `boolean`,
 * `bigint`), built-in value objects (`Date`, `RegExp`, boxed primitives, `ArrayBuffer` and views),
 * and recursive containers (`Array`, `Map`, `Set`, and own-enumerable `Object.prototype` records,
 * including cyclic graphs), while masking `Redacted` values and omitting `Error`, functions, and symbols.
 */
export function toPlainValue(value: unknown): unknown {
  return toPlainValueInternal(value, new Map())
}
