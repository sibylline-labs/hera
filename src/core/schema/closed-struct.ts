/**
 * Schema-local excess-key refusal for `Schema.Struct`.
 */

import * as Schema from "effect/Schema";
import * as SchemaAST from "effect/SchemaAST";
import { closedKeyGuard } from "./closed-guard.js";

const OPTIONAL_UNKNOWN = Schema.optionalKey(Schema.Unknown).ast;

/**
 * Builds a `Schema.Struct(fields)` that refuses any undeclared own enumerable key under every
 * decoder — even under Effect's default `onExcessProperty: "ignore"`, which otherwise strips it.
 *
 * Undeclared keys are found by a shallow probe whose property signatures are the declared keys,
 * optional with `Schema.Unknown` values, run with `onExcessProperty: "error"` before the real
 * struct decodes the object. Structs nested in `fields` therefore still follow the caller's
 * `onExcessProperty` (stripping under `decode*`, rejecting under `decode*Strict`).
 *
 * Non-plain objects fail with `InvalidType`; each undeclared own enumerable key fails with
 * `UnexpectedKey` (rendered by `HeraSchema.formatIssues` as `$key`, echoing neither the key nor
 * its value). Missing and invalid declared fields are reported by the struct itself.
 *
 * Note: Effect v4 compiles JSON Schema from the encoded side of a `decodeTo` link, so passing a
 * `closedStruct` to `Schema.toJsonSchemaDocument` or `HeraOpenApi.document` produces `{}`.
 */
export function closedStruct<const Fields extends Schema.Struct.Fields>(
  fields: Fields,
): Schema.Codec<
  Schema.Struct.Type<Fields>,
  Schema.Struct.Encoded<Fields>,
  Schema.Codec.DecodingServices<Schema.Struct<Fields>>,
  Schema.Codec.EncodingServices<Schema.Struct<Fields>>
> {
  const struct = Schema.Struct(fields);
  const keyProbe = Schema.make<Schema.Codec<unknown>>(
    new SchemaAST.Objects(
      struct.ast.propertySignatures.map((ps) => new SchemaAST.PropertySignature(ps.name, OPTIONAL_UNKNOWN)),
      [],
    ),
  );
  const decodeKeys = Schema.decodeUnknownEffect(keyProbe);

  const guard = closedKeyGuard<Schema.Struct.Encoded<Fields>, never>(struct.ast, decodeKeys);

  return Schema.Unknown.pipe(Schema.decodeTo(struct, guard)) as unknown as Schema.Codec<
    Schema.Struct.Type<Fields>,
    Schema.Struct.Encoded<Fields>,
    Schema.Codec.DecodingServices<Schema.Struct<Fields>>,
    Schema.Codec.EncodingServices<Schema.Struct<Fields>>
  >;
}
