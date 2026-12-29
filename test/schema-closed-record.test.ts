import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import { describe, expect, it } from "vitest";
import {
  HeraSchema,
  closedRecord,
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

describe("closedRecord", () => {
  const Slug = Schema.String.check(Schema.isPattern(/^[a-z]+$/u));
  const Entry = Schema.Struct({ a: Schema.String });
  const Catalog = HeraSchema.closedRecord(Slug, Entry);

  // admits: Schema.Record silently dropping invalid keys under default onExcessProperty: "ignore"; runtime decode
  it("refuses invalid own keys under default and raw decoders without echoing key or value", () => {
    const result = HeraSchema.decodeResult(Catalog, { ok: { a: "1" }, [SECRET_KEY]: { a: SECRET_VALUE } });
    expect(failureIssues(result)).toEqual([UNEXPECTED]);
    const serialized = JSON.stringify(Result.isFailure(result) ? result.failure : null);
    expect(serialized).not.toContain(SECRET_KEY);
    expect(serialized).not.toContain(SECRET_VALUE);

    expect(() => Schema.decodeUnknownSync(Catalog)({ [SECRET_KEY]: { a: "1" } })).toThrow();
    expect(() =>
      Schema.decodeUnknownSync(Catalog)({ [SECRET_KEY]: { a: "1" } }, { onExcessProperty: "ignore" }),
    ).toThrow();
  });

  // admits: excess-key check leaking strictness into nested structs or failing to run inside stripping parents; runtime decode
  it("keeps nested structs stripping under decodeResult and strict under decodeResultStrict", () => {
    const Outer = Schema.Struct({ keep: Schema.String, map: Catalog });
    expect(
      HeraSchema.decodeResult(Outer, {
        keep: "k",
        outerExtra: true,
        map: { ok: { a: "hi", innerExtra: true } },
      }),
    ).toEqual(Result.succeed({ keep: "k", map: { ok: { a: "hi" } } }));

    expect(
      failureIssues(
        HeraSchema.decodeResult(Outer, {
          keep: "k",
          outerExtra: true,
          map: { [SECRET_KEY]: { a: "hi" } },
        }),
      ),
    ).toEqual([{ ...UNEXPECTED, path: ["map", "$key"] }]);

    expect(
      failureIssues(HeraSchema.decodeResultStrict(Catalog, { ok: { a: "hi", innerExtra: true } })),
    ).toEqual([{ ...UNEXPECTED, path: ["$key", "$key"] }]);
  });

  // admits: early exit masking additional invalid keys under errors: "all", or skipping JSON-parsed __proto__; runtime decode
  it("reports one issue per invalid key including own __proto__ and ignores non-enumerable keys", () => {
    const issues = failureIssues(
      HeraSchema.decodeResult(Catalog, { A: { a: "1" }, B: { a: "2" } }),
    );
    expect(issues).toEqual([UNEXPECTED, UNEXPECTED]);

    const protoObj = JSON.parse('{"__proto__": {"a": "1"}}') as unknown;
    expect(failureIssues(HeraSchema.decodeResult(Catalog, protoObj))).toEqual([UNEXPECTED]);

    const withHidden: Record<string, { a: string }> = { ok: { a: "1" } };
    Object.defineProperty(withHidden, "HIDDEN", { value: { a: "2" }, enumerable: false });
    expect(HeraSchema.decodeResult(Catalog, withHidden)).toEqual(Result.succeed({ ok: { a: "1" } }));
  });

  // admits: non-plain inputs misreported as Filter/UnexpectedKey instead of InvalidType, or null-prototype objects rejected; runtime decode
  it("rejects non-plain objects with InvalidType and accepts null-prototype objects", () => {
    for (const bad of [null, "str", 42, [], new Date()]) {
      expect(failureIssues(HeraSchema.decodeResult(Catalog, bad))).toEqual([
        expect.objectContaining({ path: [], code: "InvalidType", expected: "object" }),
      ]);
    }
    const nullProto = Object.assign(Object.create(null) as Record<string, unknown>, {
      ok: { a: "hi" },
    });
    expect(HeraSchema.decodeResult(Catalog, nullProto)).toEqual(Result.succeed({ ok: { a: "hi" } }));
  });

  // admits: key matching drifting from Effect's property-key semantics (Number, Symbol, Literals, TemplateLiteral, Union, branded, FiniteFromString); runtime decode
  it("matches Effect key semantics across property-key schemas", () => {
    const NumRec = closedRecord(Schema.Number, Schema.String);
    expect(HeraSchema.decodeResult(NumRec, { 1: "one" })).toEqual(Result.succeed({ 1: "one" }));
    expect(failureIssues(HeraSchema.decodeResult(NumRec, { 1: "one", bad: "x" }))).toEqual([UNEXPECTED]);

    const sym = Symbol("k");
    const SymRec = closedRecord(Schema.Symbol, Schema.Number);
    expect(HeraSchema.decodeResult(SymRec, { [sym]: 1 })).toEqual(Result.succeed({ [sym]: 1 }));
    expect(failureIssues(HeraSchema.decodeResult(SymRec, { [sym]: 1, str: 2 }))).toEqual([UNEXPECTED]);

    const LitRec = closedRecord(Schema.Literals(["a", "b"]), Schema.Number);
    expect(HeraSchema.decodeResult(LitRec, { a: 1, b: 2 })).toEqual(Result.succeed({ a: 1, b: 2 }));
    expect(failureIssues(HeraSchema.decodeResult(LitRec, { a: 1 }))).toEqual([
      expect.objectContaining({ path: ["b"], code: "MissingKey" }),
    ]);
    expect(failureIssues(HeraSchema.decodeResult(LitRec, { a: 1, b: 2, c: 3 }))).toEqual([UNEXPECTED]);

    const TplRec = closedRecord(Schema.TemplateLiteral(["k_", Schema.String]), Schema.Number);
    expect(HeraSchema.decodeResult(TplRec, { k_1: 1 })).toEqual(Result.succeed({ k_1: 1 }));
    expect(failureIssues(HeraSchema.decodeResult(TplRec, { k_1: 1, bad: 2 }))).toEqual([UNEXPECTED]);

    const UnionRec = closedRecord(Schema.Union([Schema.Literal("_"), Slug]), Schema.Number);
    expect(HeraSchema.decodeResult(UnionRec, { _: 1, ab: 2 })).toEqual(Result.succeed({ _: 1, ab: 2 }));
    expect(failureIssues(HeraSchema.decodeResult(UnionRec, { _: 1, "1": 2 }))).toEqual([UNEXPECTED]);

    const OrgRec = closedRecord(HeraSchema.OrgId, Schema.Number);
    const validOrg = "org_01HZX8VQXZ9K0M1N2P3Q4R5S6T";
    expect(HeraSchema.decodeResult(OrgRec, { [validOrg]: 1 })).toEqual(
      Result.succeed({ [validOrg]: 1 }),
    );
    expect(failureIssues(HeraSchema.decodeResult(OrgRec, { bad: 1 }))).toEqual([UNEXPECTED]);

    const FinRec = closedRecord(Schema.FiniteFromString, Schema.Number);
    expect(HeraSchema.decodeResult(FinRec, { 1: 1 })).toEqual(Result.succeed({ 1: 1 }));
    expect(failureIssues(HeraSchema.decodeResult(FinRec, { 1: 1, [SECRET_KEY]: 2 }))).toEqual([
      expect.objectContaining({ path: ["$key"], code: "Filter" }),
    ]);
  });

  // admits: guard breaking encodeSync or value validation for valid keys; runtime encode/decode
  it("validates values under valid keys and round-trips through encodeSync", () => {
    expect(failureIssues(HeraSchema.decodeResult(Catalog, { ok: { a: 123 } }))).toEqual([
      expect.objectContaining({ path: ["$key", "a"], code: "InvalidType" }),
    ]);
    const value: typeof Catalog.Type = { ok: { a: "hi" } };
    expect(HeraSchema.encodeSync(Catalog, value)).toEqual({ ok: { a: "hi" } });
  });
});
