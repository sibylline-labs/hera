import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import { describe, expect, it } from "vitest";
import {
  HeraSchema,
  type HeraFormattedIssue,
  isHeraSchemaError,
} from "../src/core/schema/index.js";

const SECRET = "sk_live_strict_secret_4242";
const Config = Schema.Struct({ known: Schema.Number });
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

describe("strict decode", () => {
  // admits: a strict option leaking into the default wire decoders; parse options are runtime values no type sees
  it("default decoders keep stripping unknown keys", async () => {
    const input = { known: 1, typo: 2 };
    expect(HeraSchema.decodeResult(Config, input)).toEqual(Result.succeed({ known: 1 }));
    expect(HeraSchema.decodeSync(Config, input)).toEqual({ known: 1 });
    expect(await Effect.runPromise(HeraSchema.decodeUnknownEffect(Config, input))).toEqual({
      known: 1,
    });
  });

  // admits: an operator typo passing silently, or the key/value echoed into errors; runtime decode behaviour
  it("refuses an unknown key with a sanitized path and no echoed key or value", () => {
    const result = HeraSchema.decodeResultStrict(Config, { known: 1, typo: SECRET });
    expect(failureIssues(result)).toEqual([UNEXPECTED]);
    const serialized = JSON.stringify(Result.isFailure(result) ? result.failure : null);
    expect(serialized).not.toContain(SECRET);
    expect(serialized).not.toContain("typo");
  });

  // admits: unknown-key issues masking the declared keys' own issues under errors: all; runtime decode behaviour
  it("reports one issue per unknown key, beside the declared keys' own issues", () => {
    const issues = failureIssues(
      HeraSchema.decodeResultStrict(Config, { known: "bad", a: 1, b: 2 }),
    );
    expect(issues.filter((i) => i.code === "UnexpectedKey")).toEqual([UNEXPECTED, UNEXPECTED]);
    expect(issues).toContainEqual(expect.objectContaining({ path: ["known"], code: "InvalidType" }));
  });

  // admits: an unknown key hidden behind a union (optional) or lost in nesting; formatter walk over runtime issues
  it("reaches unknown keys in nested, optional and array-element structs", () => {
    const Nested = Schema.Struct({
      required: Schema.Struct({ a: Schema.String }),
      optional: Schema.optional(Schema.Struct({ a: Schema.String })),
      xs: Schema.Array(Schema.Struct({ a: Schema.String })),
    });
    const issues = failureIssues(
      HeraSchema.decodeResultStrict(Nested, {
        required: { a: "x", b: SECRET },
        optional: { a: "x", b: SECRET },
        xs: [{ a: "x", b: SECRET }],
      }),
    );
    expect(issues.map((i) => [i.path, i.code])).toEqual([
      [["required", "$key"], "UnexpectedKey"],
      [["optional", "$key"], "UnexpectedKey"],
      [["xs", 0, "$key"], "UnexpectedKey"],
    ]);
    expect(JSON.stringify(issues)).not.toContain(SECRET);
  });

  // admits: an untagged union flattening every member's issues, so one typo reads as several and a
  // sibling member's keys read as unexpected; formatter walk over runtime issues
  it("reports a union's unknown key only from the one member it otherwise matches", () => {
    const U = Schema.Struct({
      u: Schema.Union([Schema.Struct({ a: Schema.String }), Schema.Struct({ b: Schema.Number })]),
    });
    expect(failureIssues(HeraSchema.decodeResultStrict(U, { u: { a: "s", zz: SECRET } }))).toEqual([
      { ...UNEXPECTED, path: ["u", "$key"] },
    ]);
    const noMember = failureIssues(HeraSchema.decodeResultStrict(U, { u: { c: 1 } }));
    expect(noMember).toEqual([expect.objectContaining({ path: ["u"], code: "AnyOf" })]);
  });

  // admits: the AnyOf descent changing an ordinary union failure's report; formatter walk over runtime issues
  it("leaves a non-strict union failure reported as the union", () => {
    const U = Schema.Struct({ v: Schema.optional(Schema.Struct({ a: Schema.String })) });
    const issues = failureIssues(HeraSchema.decodeResultStrict(U, { v: 7 }));
    expect(issues).toEqual([expect.objectContaining({ path: ["v"], code: "AnyOf" })]);
  });

  // admits: strict mode refusing a Record's keys, which are data, not typos; runtime decode behaviour
  it("accepts arbitrary keys of a Record and valid input", () => {
    const WithMap = Schema.Struct({ known: Schema.Number, map: Schema.Record(Schema.String, Schema.Number) });
    const input = { known: 1, map: { anything: 2 } };
    expect(HeraSchema.decodeResultStrict(WithMap, input)).toEqual(Result.succeed(input));
    expect(HeraSchema.decodeResultStrict(WithMap)(input)).toEqual(Result.succeed(input));
  });

  // admits: the sync and Effect strict twins drifting from decodeResultStrict; runtime decode behaviour
  it("decodeSyncStrict throws and decodeUnknownEffectStrict fails with HeraSchemaError", async () => {
    expect(HeraSchema.decodeSyncStrict(Config)({ known: 1 })).toEqual({ known: 1 });
    let thrown: unknown;
    try {
      HeraSchema.decodeSyncStrict(Config, { known: 1, typo: SECRET });
    } catch (err) {
      thrown = err;
    }
    expect(isHeraSchemaError(thrown) && thrown.issues).toEqual([UNEXPECTED]);

    const exit = await Effect.runPromiseExit(
      HeraSchema.decodeUnknownEffectStrict(Config)({ known: 1, typo: SECRET }),
    );
    expect(Exit.isFailure(exit)).toBe(true);
    if (Exit.isFailure(exit)) {
      expect(JSON.stringify(exit.cause)).not.toContain(SECRET);
    }
  });

  // admits: algorithmic: Effect compiles zero-field Objects ASTs to Predicate.isNotNullish, bypassing
  // record checks and onExcessProperty; strict decoders must rewrite empty structs so only {} succeeds
  // and arrays, primitives, functions, nullish values, and string/__proto__/symbol excess keys fail
  // across decodeResultStrict, decodeSyncStrict, and decodeUnknownEffectStrict without echoing secrets.
  it("empty Schema.Struct({}) accepts {} and rejects non-objects, arrays, primitives, and unknown keys across all strict decoders", async () => {
    const Empty = Schema.Struct({});
    const AnnotatedEmpty = Schema.Struct({}).annotate({ identifier: "EmptyPayload" });

    for (const valid of [{}, Object.create(null) as Record<string, never>]) {
      const res = HeraSchema.decodeResultStrict(Empty, valid);
      expect(res).toEqual(Result.succeed({}));
      if (Result.isSuccess(res)) {
        expect(Reflect.ownKeys(res.success)).toEqual([]);
      }
      expect(HeraSchema.decodeSyncStrict(Empty, valid)).toEqual({});
      expect(await Effect.runPromise(HeraSchema.decodeUnknownEffectStrict(Empty, valid))).toEqual(
        {},
      );
    }

    const nonObjects: ReadonlyArray<unknown> = [
      [],
      [1],
      "x",
      1,
      0,
      true,
      false,
      null,
      undefined,
      1n,
      Symbol("sym"),
      () => {},
    ];
    for (const bad of nonObjects) {
      expect(failureIssues(HeraSchema.decodeResultStrict(Empty, bad))).toEqual([
        {
          path: [],
          code: "InvalidType",
          expected: "object",
          message: "Expected object",
        },
      ]);
      expect(() => HeraSchema.decodeSyncStrict(Empty, bad)).toThrow(HeraSchema.HeraSchemaError);
      const exit = await Effect.runPromiseExit(HeraSchema.decodeUnknownEffectStrict(Empty, bad));
      expect(Exit.isFailure(exit)).toBe(true);
    }

    expect(failureIssues(HeraSchema.decodeResultStrict(AnnotatedEmpty, []))).toEqual([
      {
        path: [],
        code: "InvalidType",
        expected: "EmptyPayload",
        message: "Expected EmptyPayload",
      },
    ]);

    const secretSym = Symbol(SECRET);
    const excessObjects: ReadonlyArray<unknown> = [
      { token: SECRET },
      JSON.parse(`{"__proto__":{"token":"${SECRET}"}}`) as unknown,
      { [secretSym]: SECRET },
    ];
    for (const bad of excessObjects) {
      const result = HeraSchema.decodeResultStrict(Empty, bad);
      expect(failureIssues(result)).toEqual([UNEXPECTED]);
      const serialized = JSON.stringify(Result.isFailure(result) ? result.failure : null);
      expect(serialized).not.toContain(SECRET);
      expect(serialized).not.toContain("token");

      expect(() => HeraSchema.decodeSyncStrict(Empty, bad)).toThrow(HeraSchema.HeraSchemaError);
      const exit = await Effect.runPromiseExit(HeraSchema.decodeUnknownEffectStrict(Empty, bad));
      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit)) {
        expect(JSON.stringify(exit.cause)).not.toContain(SECRET);
      }
    }

    expect(failureIssues(HeraSchema.decodeResultStrict(Empty, { a: 1, b: 2 }))).toEqual([
      UNEXPECTED,
      UNEXPECTED,
    ]);
  });

  // admits: algorithmic: strictSchema AST traversal across Objects, Arrays, Union, Declaration,
  // encoding Link chains, and forward/cyclic Suspend thunks must rewrite nested zero-field Objects
  // nodes while preserving encoding transforms, lazy Suspend evaluation, non-strict decodeResult,
  // and Schema.ObjectKeyword; runtime AST traversal and parser dispatch are invisible to tsc/ast-grep.
  it("enforces strict empty Schema.Struct({}) inside composite, union, encoded, class, and suspended schemas without altering non-strict decode or ObjectKeyword", () => {
    const Composite = Schema.Struct({
      req: Schema.Struct({}),
      opt: Schema.optional(Schema.Struct({})),
      optKey: Schema.optionalKey(Schema.Struct({})),
      arr: Schema.Array(Schema.Struct({})),
      tup: Schema.Tuple([Schema.Struct({})]),
      rec: Schema.Record(Schema.String, Schema.Struct({})),
    });

    expect(
      HeraSchema.decodeResultStrict(Composite, {
        req: {},
        arr: [{}],
        tup: [{}],
        rec: { slot: {} },
      }),
    ).toEqual(
      Result.succeed({
        req: {},
        arr: [{}],
        tup: [{}],
        rec: { slot: {} },
      }),
    );

    const compositeIssues = failureIssues(
      HeraSchema.decodeResultStrict(Composite, {
        req: [],
        opt: { leak: SECRET },
        optKey: "bad",
        arr: [{ leak: SECRET }],
        tup: [1],
        rec: { slot: { leak: SECRET } },
      }),
    );
    expect(compositeIssues.map((i) => [i.path, i.code])).toEqual([
      [["req"], "InvalidType"],
      [["opt", "$key"], "UnexpectedKey"],
      [["optKey"], "InvalidType"],
      [["arr", 0, "$key"], "UnexpectedKey"],
      [["tup", 0], "InvalidType"],
      [["rec", "$key", "$key"], "UnexpectedKey"],
    ]);
    expect(JSON.stringify(compositeIssues)).not.toContain(SECRET);

    const UnionWithNumber = Schema.Union([Schema.Struct({}), Schema.FiniteFromString]);
    expect(HeraSchema.decodeResultStrict(UnionWithNumber, {})).toEqual(Result.succeed({}));
    expect(HeraSchema.decodeResultStrict(UnionWithNumber, "42")).toEqual(Result.succeed(42));
    expect(failureIssues(HeraSchema.decodeResultStrict(UnionWithNumber, []))).toEqual([
      expect.objectContaining({ path: [], code: "AnyOf" }),
    ]);
    expect(
      failureIssues(HeraSchema.decodeResultStrict(UnionWithNumber, { leak: SECRET })),
    ).toEqual([UNEXPECTED]);

    const FromJson = Schema.fromJsonString(Schema.Struct({}));
    expect(HeraSchema.decodeResultStrict(FromJson, "{}")).toEqual(Result.succeed({}));
    for (const raw of ["[]", '"x"', "1", `{"token":"${SECRET}"}`]) {
      const res = HeraSchema.decodeResultStrict(FromJson, raw);
      expect(Result.isFailure(res)).toBe(true);
      if (Result.isFailure(res)) {
        expect(JSON.stringify(res.failure)).not.toContain(SECRET);
      }
    }

    class EmptyEvent extends Schema.Class<EmptyEvent>("EmptyEvent")({}) {}
    const constructed = HeraSchema.decodeResultStrict(EmptyEvent, {});
    expect(Result.isSuccess(constructed) && constructed.success instanceof EmptyEvent).toBe(true);
    expect(
      Result.isSuccess(HeraSchema.decodeResultStrict(EmptyEvent, new EmptyEvent({}))),
    ).toBe(true);
    expect(failureIssues(HeraSchema.decodeResultStrict(EmptyEvent, []))).toEqual([
      {
        path: [],
        code: "InvalidType",
        expected: "object",
        message: "Expected object",
      },
    ]);
    expect(
      failureIssues(HeraSchema.decodeResultStrict(EmptyEvent, { leak: SECRET })),
    ).toEqual([UNEXPECTED]);

    const ForwardParent = Schema.Struct({
      child: Schema.suspend((): Schema.Codec<Record<string, never>> => ForwardChild),
    });
    const decodeForward = HeraSchema.decodeResultStrict(ForwardParent);
    const ForwardChild = Schema.Struct({});
    expect(decodeForward({ child: {} })).toEqual(Result.succeed({ child: {} }));
    expect(failureIssues(decodeForward({ child: [] }))).toEqual([
      expect.objectContaining({ path: ["child"], code: "InvalidType" }),
    ]);
    expect(failureIssues(decodeForward({ child: { leak: SECRET } }))).toEqual([
      { ...UNEXPECTED, path: ["child", "$key"] },
    ]);

    interface Tree {
      readonly meta: Record<string, never>;
      readonly children: ReadonlyArray<Tree>;
    }
    const TreeSchema: Schema.Codec<Tree> = Schema.Struct({
      meta: Schema.Struct({}),
      children: Schema.Array(Schema.suspend(() => TreeSchema)),
    });
    expect(
      HeraSchema.decodeResultStrict(TreeSchema, {
        meta: {},
        children: [{ meta: {}, children: [] }],
      }),
    ).toEqual(Result.succeed({ meta: {}, children: [{ meta: {}, children: [] }] }));
    expect(
      failureIssues(
        HeraSchema.decodeResultStrict(TreeSchema, {
          meta: {},
          children: [{ meta: { leak: SECRET }, children: [] }],
        }),
      ),
    ).toEqual([{ ...UNEXPECTED, path: ["children", 0, "meta", "$key"] }]);

    // Non-strict wire decode and Schema.ObjectKeyword retain their Effect semantics.
    expect(Result.isSuccess(HeraSchema.decodeResult(Schema.Struct({}), { extra: 1 }))).toBe(true);
    expect(Result.isSuccess(HeraSchema.decodeResultStrict(Schema.ObjectKeyword, [1, 2]))).toBe(
      true,
    );
  });
});
