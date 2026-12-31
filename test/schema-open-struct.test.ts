import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import { describe, expect, it } from "vitest";
import { type HeraFormattedIssue, HeraSchema, isHeraSchemaError } from "../src/core/schema/index.js";

function issuesOf(result: Result.Result<unknown, unknown>): ReadonlyArray<HeraFormattedIssue> {
  if (Result.isSuccess(result) || !isHeraSchemaError(result.failure)) {
    throw new Error("expected a HeraSchemaError failure");
  }
  return result.failure.issues;
}

describe("openStruct", () => {
  const Open = HeraSchema.openStruct({
    count: Schema.NumberFromString,
    inner: Schema.Struct({ a: Schema.String }),
  });
  const Outer = Schema.Struct({
    open: Open,
    closed: HeraSchema.closedStruct({ b: Schema.String }),
    plain: Schema.Struct({ c: Schema.String }),
  });
  const open = { count: "42", inner: { a: "a" }, extra: { deep: 1 } };
  const input = { open, closed: { b: "b" }, plain: { c: "c" } };
  const decoded = { ...input, open: { ...open, count: 42 } };

  // admits: integration: Effect's rest signature under Hera's stripping decoder, beside a closed and a plain struct; an Effect upgrade can change any of the three
  it("keeps unknown keys on that struct only, and leaves a transformed field alone", () => {
    const noisy = {
      ...input,
      extra: 1,
      open: { ...open, inner: { a: "a", extra: 1 } },
      plain: { c: "c", extra: 1 },
    };
    expect(HeraSchema.decodeResult(Outer, noisy)).toEqual(Result.succeed(decoded));
    expect(issuesOf(HeraSchema.decodeResult(Outer, { ...input, closed: { b: "b", extra: 1 } }))).toEqual([
      expect.objectContaining({ path: ["closed", "$key"], code: "UnexpectedKey" }),
    ]);
    expect(HeraSchema.encodeSync(Open, { count: 42, inner: { a: "a" }, extra: 1 })).toEqual({
      count: "42",
      inner: { a: "a" },
      extra: 1,
    });
  });

  // admits: integration: the strict decoder rewrites the schema's AST before it decodes, so an open struct could turn closed there with no type error
  it("stays open under the strict decoder, which still refuses keys in a struct nested inside it", () => {
    expect(HeraSchema.decodeResultStrict(Outer, input)).toEqual(Result.succeed(decoded));
    expect(
      issuesOf(HeraSchema.decodeResultStrict(Outer, { ...input, open: { ...open, inner: { a: "a", extra: 1 } } })),
    ).toEqual([expect.objectContaining({ path: ["open", "inner", "$key"], code: "UnexpectedKey" })]);
  });
});
