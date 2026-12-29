/**
 * Refuses a `Schema.isPattern` regex that effect cannot export to JSON Schema.
 *
 * `isPattern` emits a `pattern` only when the regex flags match `PATTERN_EXPORT_FLAGS`; any other
 * flags make it export an omitted constraint and `Schema.toJsonSchemaDocument` reports nothing, so
 * an exported OpenAPI spec or agent tool schema would lose the check without a trace.
 */

import * as Schema from "effect/Schema"

const PATTERN_EXPORT_FLAGS = /^[dg]*uy?$/
const IS_PATTERN_ID = "effect/schema/isPattern"

function unexportable(node: unknown, found: string[]): void {
  if (Array.isArray(node)) {
    for (const item of node) unexportable(item, found)
    return
  }
  if (typeof node !== "object" || node === null) return
  const record = node as Record<string, unknown>
  if (record["id"] === IS_PATTERN_ID) {
    const payload = record["payload"] as { source?: unknown; flags?: unknown } | undefined
    if (typeof payload?.source === "string" && typeof payload.flags === "string" && !PATTERN_EXPORT_FLAGS.test(payload.flags)) {
      found.push(`/${payload.source}/${payload.flags}`)
    }
    return
  }
  for (const value of Object.values(record)) unexportable(value, found)
}

/** Throws a `TypeError` naming `caller`, `owner`, and each `isPattern` regex in `schema` that would be dropped. */
export function assertExportablePatterns(schema: Schema.Constraint, owner: string, caller = "HeraOpenApi.document"): void {
  const found: string[] = []
  unexportable(Schema.toRepresentation(schema), found)
  if (found.length > 0) {
    throw new TypeError(
      `${caller}: "${owner}" has Schema.isPattern ${found.join(", ")} that effect cannot export to JSON Schema (flags must match ${String(PATTERN_EXPORT_FLAGS)}), so the exported schema would drop the pattern; add the u flag`
    )
  }
}
