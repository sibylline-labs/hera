import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import { describe, expect, it } from "vitest";
import {
  HeraSchema,
  type HeraFormattedIssue,
  isHeraSchemaError,
} from "../src/core/schema/index.js";

const SECRET_KEY = "sk_live_key_9999";
const SECRET_VALUE = "sk_live_value_8888";

const UNEXPECTED: HeraFormattedIssue = {
  path: ["$key"],
  code: "UnexpectedKey",
  expected: "no unexpected keys",
  message: "Unexpected key in object",
};

function failureIssues(result: Result.Result<unknown, unknown>): ReadonlyArray<HeraFormattedIssue> {
  if (Result.isSuccess(result) || !isHeraSchemaError(result.failure)) {
    throw new Error("expected a HeraSchemaError failure");
  }
  return result.failure.issues;
}

describe("closedStruct", () => {
  const Inner = Schema.Struct({ a: Schema.String });
  const Wire = HeraSchema.closedStruct({
    name: Schema.String,
    tag: Schema.optionalKey(Schema.String),
    inner: Inner,
  });

  // admits: Schema.Struct silently stripping undeclared keys under default onExcessProperty: "ignore"; runtime decode
  it("refuses undeclared own keys under default and raw decoders without echoing key or value", () => {
    const input = { name: "n", inner: { a: "1" }, [SECRET_KEY]: SECRET_VALUE };
    const result = HeraSchema.decodeResult(Wire, input);
    expect(failureIssues(result)).toEqual([UNEXPECTED]);
    const serialized = JSON.stringify(Result.isFailure(result) ? result.failure : null);
    expect(serialized).not.toContain(SECRET_KEY);
    expect(serialized).not.toContain(SECRET_VALUE);

    expect(() => Schema.decodeUnknownSync(Wire)(input)).toThrow();
    expect(() => Schema.decodeUnknownSync(Wire)(input, { onExcessProperty: "ignore" })).toThrow();
    expect(HeraSchema.decodeResult(Wire, { name: "n", inner: { a: "1" } })).toEqual(
      Result.succeed({ name: "n", inner: { a: "1" } }),
    );
  });

  // admits: excess-key check leaking strictness into nested structs or failing inside stripping parents; runtime decode
  it("keeps nested structs stripping under decodeResult and strict under decodeResultStrict", () => {
    const Outer = Schema.Struct({ keep: Schema.String, wire: Wire });
    expect(
      HeraSchema.decodeResult(Outer, {
        keep: "k",
        outerExtra: true,
        wire: { name: "n", inner: { a: "hi", innerExtra: true } },
      }),
    ).toEqual(Result.succeed({ keep: "k", wire: { name: "n", inner: { a: "hi" } } }));

    expect(
      failureIssues(
        HeraSchema.decodeResult(Outer, { keep: "k", wire: { name: "n", inner: { a: "1" }, extra: 1 } }),
      ),
    ).toEqual([{ ...UNEXPECTED, path: ["wire", "$key"] }]);

    expect(
      failureIssues(
        HeraSchema.decodeResultStrict(Wire, { name: "n", inner: { a: "hi", innerExtra: true } }),
      ),
    ).toEqual([{ ...UNEXPECTED, path: ["inner", "$key"] }]);
  });

  // admits: early exit masking additional undeclared keys, own __proto__ or symbol keys, or counting non-enumerables; runtime decode
  it("reports one issue per undeclared key including own __proto__ and symbols", () => {
    const base = { name: "n", inner: { a: "1" } };
    expect(failureIssues(HeraSchema.decodeResult(Wire, { ...base, x: 1, y: 2 }))).toEqual([
      UNEXPECTED,
      UNEXPECTED,
    ]);

    const protoObj = JSON.parse('{"name":"n","inner":{"a":"1"},"__proto__":{"a":"1"}}') as unknown;
    expect(failureIssues(HeraSchema.decodeResult(Wire, protoObj))).toEqual([UNEXPECTED]);

    expect(failureIssues(HeraSchema.decodeResult(Wire, { ...base, [Symbol("s")]: 1 }))).toEqual([
      UNEXPECTED,
    ]);

    const hidden: Record<string, unknown> = { ...base };
    Object.defineProperty(hidden, "HIDDEN", { value: 1, enumerable: false });
    expect(HeraSchema.decodeResult(Wire, hidden)).toEqual(Result.succeed(base));
  });

  // admits: non-plain inputs misreported as UnexpectedKey instead of InvalidType, or null-prototype objects rejected; runtime decode
  it("rejects non-plain objects with InvalidType and accepts null-prototype objects", () => {
    for (const bad of [null, "str", 42, [], new Date()]) {
      expect(failureIssues(HeraSchema.decodeResult(Wire, bad))).toEqual([
        expect.objectContaining({ path: [], code: "InvalidType", expected: "object" }),
      ]);
    }
    const nullProto = Object.assign(Object.create(null) as Record<string, unknown>, {
      name: "n",
      inner: { a: "1" },
    });
    expect(HeraSchema.decodeResult(Wire, nullProto)).toEqual(
      Result.succeed({ name: "n", inner: { a: "1" } }),
    );
  });

  // admits: guard swallowing the struct's own missing/invalid-field issues or breaking encodeSync; runtime encode/decode
  it("still reports missing and invalid declared fields and round-trips through encodeSync", () => {
    expect(failureIssues(HeraSchema.decodeResult(Wire, { inner: { a: "1" } }))).toEqual([
      expect.objectContaining({ path: ["name"], code: "MissingKey" }),
    ]);
    expect(failureIssues(HeraSchema.decodeResult(Wire, { name: 1, inner: { a: "1" } }))).toEqual([
      expect.objectContaining({ path: ["name"], code: "InvalidType" }),
    ]);
    const value: typeof Wire.Type = { name: "n", inner: { a: "hi" } };
    expect(HeraSchema.encodeSync(Wire, value)).toEqual({ name: "n", inner: { a: "hi" } });
  });
});
