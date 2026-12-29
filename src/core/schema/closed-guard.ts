/**
 * Shared excess-key guard behind `closedRecord` and `closedStruct`. Not exported from the barrel.
 */

import * as Effect from "effect/Effect";
import type * as SchemaAST from "effect/SchemaAST";
import * as SchemaIssue from "effect/SchemaIssue";
import * as SchemaTransformation from "effect/SchemaTransformation";

export function isPlainObject(input: unknown): input is Record<PropertyKey, unknown> {
  if (typeof input !== "object" || input === null || Array.isArray(input)) {
    return false;
  }
  const proto: unknown = Object.getPrototypeOf(input);
  return proto === Object.prototype || proto === null;
}

export function shallowKeysOnly(input: Record<PropertyKey, unknown>): Record<PropertyKey, undefined> {
  const copy: Record<PropertyKey, undefined> = Object.create(null);
  const ownKeys = Reflect.ownKeys(input);
  for (let i = 0; i < ownKeys.length; i++) {
    const key = ownKeys[i];
    if (key !== undefined && Object.prototype.propertyIsEnumerable.call(input, key)) {
      copy[key] = undefined;
    }
  }
  return copy;
}

/**
 * A transformation that passes a plain object through once `decodeKeys` accepts a shallow copy of
 * its own enumerable keys under `onExcessProperty: "error"`; anything else fails with `InvalidType`
 * against `target`.
 */
export function closedKeyGuard<E, R>(
  target: SchemaAST.AST,
  decodeKeys: (
    input: unknown,
    options: SchemaAST.ParseOptions,
  ) => Effect.Effect<unknown, { readonly issue: SchemaIssue.Issue }, R>,
): SchemaTransformation.Transformation<E, unknown, R, never> {
  return SchemaTransformation.transformEffect<E, unknown, R>({
    decode: (input, options) => {
      if (!isPlainObject(input)) {
        return Effect.fail(new SchemaIssue.InvalidType(target, input, options));
      }
      return decodeKeys(shallowKeysOnly(input), {
        ...options,
        onExcessProperty: "error",
      }).pipe(
        Effect.mapError((err) => err.issue),
        Effect.as(input as E),
      );
    },
    encode: (encoded) => Effect.succeed(encoded),
  });
}
