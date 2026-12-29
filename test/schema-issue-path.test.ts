import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as SchemaIssue from "effect/SchemaIssue";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { HeraSchema, type HeraSchemaError, isHeraSchemaError } from "../src/core/schema/index.js";

const MARK = "sib_live_MARKED";

type Path = ReadonlyArray<PropertyKey>;
type Decodable = Schema.Codec<unknown, unknown>;

/** A schema, an input it accepts, a path into both, and how that path must print. */
interface Shape {
  readonly schema: Schema.Top;
  readonly value: unknown;
  readonly raw: Path;
  readonly shown: Path;
}

const caught = (run: () => unknown): HeraSchemaError | undefined => {
  try {
    run();
    return undefined;
  } catch (error) {
    if (isHeraSchemaError(error)) return error;
    throw error;
  }
};

const failureOf = (result: Result.Result<unknown, HeraSchemaError>): HeraSchemaError | undefined =>
  Result.isFailure(result) ? result.failure : undefined;

const DECODERS: Readonly<Record<string, (schema: Decodable, input: unknown) => HeraSchemaError | undefined>> = {
  decodeResult: (schema, input) => failureOf(HeraSchema.decodeResult(schema, input)),
  decodeResultStrict: (schema, input) => failureOf(HeraSchema.decodeResultStrict(schema, input)),
  decodeSync: (schema, input) => caught(() => HeraSchema.decodeSync(schema, input)),
  decodeSyncStrict: (schema, input) => caught(() => HeraSchema.decodeSyncStrict(schema, input)),
  decodeUnknownEffect: (schema, input) =>
    failureOf(Effect.runSync(Effect.result(HeraSchema.decodeUnknownEffect(schema, input)))),
  decodeUnknownEffectStrict: (schema, input) =>
    failureOf(Effect.runSync(Effect.result(HeraSchema.decodeUnknownEffectStrict(schema, input)))),
};

const pointingAt = (schema: Schema.Top, path: Path): Decodable =>
  schema.pipe(Schema.check(Schema.makeFilter(() => ({ path, issue: "refused" })))) as unknown as Decodable;

const pathsOf = (error: HeraSchemaError | undefined): ReadonlyArray<Path> => error?.issues.map((i) => i.path) ?? [];

/** Everything an error prints, symbols included. */
const surfaceOf = (error: HeraSchemaError | undefined): string =>
  error === undefined
    ? ""
    : [error.message, JSON.stringify(error), ...error.issues.flatMap((i) => i.path.map(String))].join("\n");

const markedKey = fc.string({ maxLength: 6 }).map((suffix) => `${MARK}${suffix}`);
const markedSegment = fc.oneof(markedKey, markedKey.map((key) => Symbol(key)));
const mask = (path: Path): Path => path.map((seg) => (typeof seg === "number" ? seg : "$key"));
/** What a check may answer below a schema that declares nothing. */
const undeclaredTail = fc.array(fc.oneof(markedSegment, fc.nat(9)), { maxLength: 3 });

const leaf: fc.Arbitrary<Shape> = fc
  .tuple(
    fc.constantFrom<readonly [Schema.Top, unknown]>(
      [Schema.String, "x"],
      [Schema.Unknown, { [MARK]: 1 }],
      [Schema.Any, { [MARK]: 1 }],
      [Schema.ObjectKeyword, { [MARK]: 1 }],
      [Schema.Option(Schema.String), Option.some("x")],
    ),
    undeclaredTail,
  )
  .map(([[schema, value], raw]) => ({ schema, value, raw, shown: mask(raw) }));

const undeclaredField: fc.Arbitrary<Shape> = fc.tuple(markedSegment, undeclaredTail).map(([key, tail]) => ({
  schema: Schema.Struct({ a: Schema.optional(Schema.String) }),
  value: {},
  raw: [key, ...tail],
  shown: ["$key", ...mask(tail)],
}));

const below = (child: Shape, segment: PropertyKey, shown: PropertyKey, schema: Schema.Top, value: unknown): Shape => ({
  schema,
  value,
  raw: [segment, ...child.raw],
  shown: [shown, ...child.shown],
});

const wrap = (child: Shape, name: string, key: string): ReadonlyArray<Shape> => {
  class Model extends Schema.Class<Model>("Model")({ [name]: child.schema }) {}
  const Tree: Schema.Codec<unknown, unknown> = Schema.Struct({
    next: Schema.optional(Schema.suspend(() => Tree)),
    item: Schema.optional(child.schema),
  }) as never;
  const renamed = Schema.Struct({ [name]: child.schema }).pipe(Schema.encodeKeys({ [name]: "wire" }));
  const instance = HeraSchema.decodeSync(Model as unknown as Decodable, { [name]: child.value });
  const item = below(child, "item", "item", Tree, { next: { next: { item: child.value } } });
  return [
    below(child, name, name, Schema.Struct({ [name]: child.schema }), { [name]: child.value }),
    below(child, name, name, renamed, { wire: child.value }),
    below(child, name, name, HeraSchema.closedStruct({ [name]: child.schema }), { [name]: child.value }),
    below(child, name, name, Model, { [name]: child.value }),
    below(child, name, name, Schema.toType(Model), instance),
    below(child, key, "$key", Schema.Record(Schema.String, child.schema), { [key]: child.value }),
    below(child, 0, 0, Schema.Array(child.schema), [child.value]),
    below(child, 1, 1, Schema.Tuple([Schema.String, child.schema]), ["x", child.value]),
    { ...child, schema: Schema.Union([Schema.Number, child.schema]) },
    { ...child, schema: Schema.suspend(() => child.schema as Decodable) },
    { ...item, raw: ["next", "next", ...item.raw], shown: ["next", "next", ...item.shown] },
  ];
};

const shape: fc.Arbitrary<Shape> = fc.letrec<{ node: Shape }>((tie) => ({
  node: fc.oneof(
    { maxDepth: 5, withCrossShrink: true },
    leaf,
    undeclaredField,
    fc
      .tuple(tie("node"), fc.constantFrom("a", "b"), markedKey, fc.nat())
      .map(([child, name, key, pick]) => {
        const shapes = wrap(child, name, key);
        return shapes[pick % shapes.length] ?? child;
      }),
  ),
})).node;

/** Any JSON-like input whose undeclared keys and strings are marked. */
const markedInput: fc.Arbitrary<unknown> = fc.letrec((tie) => ({
  node: fc.oneof(
    { maxDepth: 4 },
    fc.oneof(markedKey, fc.integer(), fc.constant(null)),
    fc.array(tie("node"), { maxLength: 3 }),
    fc.dictionary(fc.oneof(markedKey, fc.constantFrom("a", "b", "next", "item")), tie("node"), { maxKeys: 4 }),
  ),
})).node;

describe("issue paths", () => {
  // admits: algorithmic: which segments of a check's path came from the input is runtime data, read
  // against random schemas through every decoder; no type or lint sees it
  it("prints every declared key and index, and no input key, at the path a check points at", () => {
    fc.assert(
      fc.property(shape, (child) => {
        const root = below(child, "root", "root", Schema.Struct({ root: child.schema }), { root: child.value });
        const schema = pointingAt(root.schema, root.raw);
        for (const [name, decoder] of Object.entries(DECODERS)) {
          const error = decoder(schema, root.value);
          expect({ name, paths: pathsOf(error) }).toEqual({ name, paths: [root.shown] });
          expect(surfaceOf(error)).not.toContain(MARK);
        }
        const decoded = HeraSchema.decodeSync(root.schema as Decodable, root.value);
        const encoded = caught(() => HeraSchema.encodeSync(schema, decoded));
        expect(pathsOf(encoded)).toEqual([root.shown]);
        expect(surfaceOf(encoded)).not.toContain(MARK);
      }),
      { numRuns: 500 },
    );
  });

  // admits: algorithmic: an issue formatted with no schema around it has nothing to declare its keys
  it("masks a key in an issue that carries no schema", () => {
    const issue = new SchemaIssue.Pointer([MARK, 0, Symbol(MARK)], new SchemaIssue.InvalidValue());
    expect(HeraSchema.formatIssues(issue).map((i) => i.path)).toEqual([["$key", 0, "$key"]]);
  });

  // admits: algorithmic: the same guarantee when the input does not fit the schema
  it("prints no input key or string when the input does not fit", () => {
    fc.assert(
      fc.property(shape, markedInput, (child, input) => {
        const schema = Schema.Struct({ root: child.schema }) as unknown as Decodable;
        for (const candidate of [input, { root: input }]) {
          for (const decoder of Object.values(DECODERS)) {
            expect(surfaceOf(decoder(schema, candidate))).not.toContain(MARK);
          }
        }
      }),
      { numRuns: 500 },
    );
  });

  // admits: algorithmic: the walk recursed without end on a schema that suspends to itself, and
  // doubled at every segment of a recursive union
  it("terminates on recursive schemas, in time linear in the path", () => {
    const Loop: Decodable = Schema.Union([Schema.String, Schema.suspend(() => Loop)]) as never;
    const loops = Schema.Struct({ loop: Loop });
    const paths = (schema: Schema.Top, path: Path, input: unknown) =>
      pathsOf(HeraSchema.decodeResult(pointingAt(schema, path), input).pipe(failureOf));
    expect(paths(loops, ["loop", MARK], { loop: "x" })).toEqual([["loop", "$key"]]);
    expect(paths(loops, ["loop"], { loop: "x" })).toEqual([["loop"]]);

    const Node: Decodable = Schema.Union([
      Schema.Struct({ next: Schema.optional(Schema.suspend(() => Node)) }),
      Schema.Struct({ next: Schema.optional(Schema.suspend(() => Node)), leaf: Schema.optional(Schema.String) }),
    ]) as never;
    const deep = Array.from({ length: 200 }, () => "next");
    expect(paths(Schema.Struct({ node: Node }), ["node", ...deep, MARK], { node: {} })).toEqual([
      ["node", ...deep, "$key"],
    ]);
  });
});
