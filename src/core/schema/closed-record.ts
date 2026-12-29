/**
 * Schema-local excess-key refusal for `Schema.Record`.
 */

import * as Schema from "effect/Schema";
import * as SchemaAST from "effect/SchemaAST";
import { closedKeyGuard } from "./closed-guard.js";

const OPTIONAL_UNKNOWN = Schema.optionalKey(Schema.Unknown).ast;

/**
 * Builds a `Schema.Record(key, value)` whose own enumerable keys must satisfy `key`
 * under every decoder — even under Effect's default `onExcessProperty: "ignore"`,
 * which otherwise drops keys that fail the key schema without validating their values.
 *
 * Keys are validated via a shallow probe whose property signatures are optional and
 * whose values are `Schema.Unknown`, run with `onExcessProperty: "error"` before
 * `Schema.Record(key, value)` decodes the real object. Nested structs inside `value`
 * therefore still follow the caller's `onExcessProperty` option (stripping under
 * `decode*`, rejecting under `decode*Strict`).
 *
 * Non-plain objects fail with `InvalidType`; each invalid own enumerable key fails with
 * `UnexpectedKey` (rendered by `HeraSchema.formatIssues` as `$key`, echoing neither the
 * key nor its value).
 *
 * Note: Effect v4 compiles JSON Schema from the encoded side of a `decodeTo` link, so
 * passing a `closedRecord` to `Schema.toJsonSchemaDocument` or `HeraOpenApi.document`
 * produces `{}`.
 */
export function closedRecord<
  const Key extends Schema.Record.Key,
  const Value extends Schema.Constraint,
>(
  key: Key,
  value: Value,
): Schema.Codec<
  Schema.Record.Type<Key, Value>,
  Schema.Record.Encoded<Key, Value>,
  Schema.Record.DecodingServices<Key, Value>,
  Schema.Record.EncodingServices<Key, Value>
> {
  const rec = Schema.Record(key, value);
  const keyProbe = Schema.make(
    new SchemaAST.Objects(
      rec.ast.propertySignatures.map((ps) => new SchemaAST.PropertySignature(ps.name, OPTIONAL_UNKNOWN)),
      rec.ast.indexSignatures.map((is) => new SchemaAST.IndexSignature(is.parameter, SchemaAST.unknown)),
    ),
  );
  const decodeKeys = Schema.decodeUnknownEffect(keyProbe);

  const guard = closedKeyGuard<Schema.Record.Encoded<Key, Value>, Key["DecodingServices"]>(rec.ast, decodeKeys);

  return Schema.Unknown.pipe(Schema.decodeTo(rec, guard)) as unknown as Schema.Codec<
    Schema.Record.Type<Key, Value>,
    Schema.Record.Encoded<Key, Value>,
    Schema.Record.DecodingServices<Key, Value>,
    Schema.Record.EncodingServices<Key, Value>
  >;
}
