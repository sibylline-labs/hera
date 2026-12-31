/**
 * Schema-local passthrough of undeclared keys for `Schema.Struct`.
 */

import * as Schema from "effect/Schema";

/**
 * Builds a `Schema.Struct(fields)` that keeps every undeclared own string key, value untouched, under
 * every decoder: `decode*`, which otherwise strips it, and `decode*Strict`, which otherwise refuses it.
 * The counterpart of `closedStruct`.
 *
 * Only this struct is open. The structs around it, and those nested in `fields`, still follow the
 * caller's `onExcessProperty`. Undeclared symbol keys do too: stripped by default, refused when strict.
 */
export function openStruct<const Fields extends Schema.Struct.Fields>(
  fields: Fields,
): Schema.StructWithRest<Schema.Struct<Fields>, readonly [Schema.$Record<Schema.String, Schema.Unknown>]> {
  return Schema.StructWithRest(Schema.Struct(fields), [Schema.Record(Schema.String, Schema.Unknown)]);
}
