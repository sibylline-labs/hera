import * as Schema from "effect/Schema"
import { describe, expect, it } from "vitest"
import { HeraOpenApi, type HeraOpenApiOperation } from "../src/core/openapi/index"

// A small framework-local API: two shared components, a path param, a query, a body and an
// error response, so every branch of the document builder runs without a product contract.
const Part = Schema.Struct({ sku: Schema.String, qty: Schema.Int }).annotate({ identifier: "Part" })
const Widget = Schema.Struct({ id: Schema.String, name: Schema.String, parts: Schema.Array(Part) }).annotate({
  identifier: "Widget",
})
const Problem = Schema.Struct({ type: Schema.String, status: Schema.Int }).annotate({ identifier: "Problem" })

const OPERATIONS: ReadonlyArray<HeraOpenApiOperation> = [
  {
    operationId: "widgetsCreate",
    method: "POST",
    path: "/v1/widgets",
    security: [{ bearer: [] }],
    body: Schema.Struct({ name: Schema.String, parts: Schema.Array(Part) }),
    responses: { "201": { description: "created", schema: Widget }, default: { description: "error", schema: Problem, contentType: "application/problem+json" } },
  },
  {
    operationId: "widgetsGet",
    method: "GET",
    path: "/v1/widgets/{widget_id}",
    params: Schema.Struct({ widget_id: Schema.String }),
    responses: { "200": { description: "ok", schema: Widget }, "404": { description: "missing", schema: Problem } },
  },
  {
    operationId: "partsList",
    method: "GET",
    path: "/v1/parts",
    query: Schema.Struct({ cursor: Schema.optional(Schema.String) }),
    responses: { "200": { description: "ok", schema: Schema.Array(Part) } },
  },
]

const widgetsDocument = () =>
  HeraOpenApi.document({
    info: { title: "Widgets", version: "1.0.0" },
    securitySchemes: { bearer: { type: "http", scheme: "bearer" } },
    operations: OPERATIONS,
  })

function refsOf(value: unknown, out: Array<string> = []): Array<string> {
  if (Array.isArray(value)) {
    for (const item of value) refsOf(item, out)
  } else if (typeof value === "object" && value !== null) {
    for (const [key, child] of Object.entries(value)) {
      if (key === "$ref" && typeof child === "string") out.push(child)
      else refsOf(child, out)
    }
  }
  return out
}

describe("HeraOpenApi.document", () => {
  // admits: map-iteration order leaking into the output, so a regenerated spec diffs with no
  // contract change; key order is invisible to types and to deep equality.
  it("is byte-identical across calls and sorts paths, methods and component names", () => {
    const first = JSON.stringify(widgetsDocument(), null, 2)
    expect(JSON.stringify(widgetsDocument(), null, 2)).toBe(first)
    const doc = widgetsDocument()
    const paths = Object.keys(doc.paths)
    expect(paths).toEqual([...paths].sort())
    const names = Object.keys(doc.components.schemas)
    expect(names).toEqual([...names].sort())
    expect(names).toEqual(expect.arrayContaining(["Part", "Problem", "Widget"]))
  })

  // admits: a `$ref` left pointing at `#/$defs/...` or at a definition never merged into
  // components, which every OpenAPI consumer rejects; JSON Schema output is untyped.
  it("resolves every $ref inside components.schemas", () => {
    const doc = widgetsDocument()
    const refs = refsOf(doc)
    expect(refs.length).toBeGreaterThan(0)
    for (const ref of refs) {
      expect(ref.startsWith("#/components/schemas/"), ref).toBe(true)
      expect(doc.components.schemas[ref.slice("#/components/schemas/".length)], ref).toBeDefined()
    }
    const operations = Object.values(doc.paths).flatMap((byMethod) => Object.keys(byMethod))
    expect(operations).toHaveLength(OPERATIONS.length)
  })

  // admits: two different schemas sharing an identifier silently overwriting one another in
  // components, so one operation documents the other's shape; a runtime merge no type checks.
  it("throws on two different definitions under one name and dedupes identical ones", () => {
    const op = (operationId: string, p: string, schema: Schema.Top): HeraOpenApiOperation => ({
      operationId,
      method: "POST",
      path: p,
      body: Schema.Struct({ value: schema }),
      responses: { "200": { description: "ok" } },
    })
    const Shared = Schema.String.annotate({ identifier: "Shared" })
    const same = HeraOpenApi.document({
      info: { title: "t", version: "1" },
      operations: [op("a", "/a", Shared), op("b", "/b", Shared)],
    })
    expect(Object.keys(same.components.schemas)).toEqual(["Shared"])

    const Other = Schema.Int.annotate({ identifier: "Shared" })
    expect(() =>
      HeraOpenApi.document({
        info: { title: "t", version: "1" },
        operations: [op("a", "/a", Shared), op("b", "/b", Other)],
      })
    ).toThrow(/Shared/)
  })

  // admits: a path template whose `{name}` placeholders disagree with the params struct, which
  // yields an invalid OpenAPI document; the path is a plain string to the type checker.
  it("throws when a path's {param} placeholders disagree with the params struct", () => {
    expect(() =>
      HeraOpenApi.document({
        info: { title: "t", version: "1" },
        operations: [
          {
            operationId: "get",
            method: "GET",
            path: "/things/{thing_id}",
            params: Schema.Struct({ id: Schema.String }),
            responses: { "200": { description: "ok" } },
          },
        ],
      })
    ).toThrow(/thing_id/)
  })

  describe("isPattern export guard", () => {
    const withPattern = (re: RegExp) =>
      Schema.Struct({ items: Schema.Array(Schema.Struct({ code: Schema.String.pipe(Schema.check(Schema.isPattern(re))) })) })
    const build = (re: RegExp) =>
      HeraOpenApi.document({
        info: { title: "t", version: "1" },
        operations: [
          {
            operationId: "create",
            method: "POST",
            path: "/things",
            body: withPattern(re),
            responses: { "200": { description: "ok" } },
          },
        ],
      })

    // admits: boundary-io: effect@4 drops an isPattern regex with flags outside /^[dg]*uy?$/ from the
    // JSON Schema with no warning; only the document builder sees the whole exported tree to refuse it.
    it.each([/^[a-z]+$/, /^[a-z]+$/i, /^[a-z]+$/iu])("throws for %s, naming the operation and regex", (re) => {
      expect(() => build(re)).toThrow(/"create".*isPattern.*u flag/)
      expect(() => build(re)).toThrow(re.source)
    })

    // admits: boundary-io: pins that the guard leaves exportable flags alone and the pattern reaches the spec.
    it.each([/^[a-z]+$/u, /^[a-z]+$/gu])("exports the pattern for %s", (re) => {
      const doc = build(re)
      expect(JSON.stringify(doc)).toContain('"pattern":"^[a-z]+$"')
    })
  })

  describe("optional and nullable wire schemas", () => {
    class ItemClass extends Schema.Class<ItemClass>("ItemClass")({
      id: Schema.String,
      note: Schema.optional(Schema.String),
    }) {}

    function countNullArms(value: unknown): number {
      if (Array.isArray(value)) {
        return value.reduce<number>((sum, item) => sum + countNullArms(item), 0)
      }
      if (typeof value === "object" && value !== null) {
        const record = value as Record<string, unknown>
        const self = record["type"] === "null" ? 1 : 0
        return self + Object.values(record).reduce<number>((sum, child) => sum + countNullArms(child), 0)
      }
      return 0
    }

    // admits: algorithmic: wire-AST Undefined elimination across Union, encoding links, Tuple elements,
    // Class fields, Void and custom Null codecs must match HeraSchema.decodeResult runtime null acceptance;
    // JSON Schema generation is untyped and invisible to static lint.
    it("omits { type: \"null\" } on every optional/Undefined form that HeraSchema refuses null on, and keeps a single { type: \"null\" } where HeraSchema accepts null", async () => {
      const { Effect, Result, SchemaGetter } = await import("effect")
      const { HeraSchema } = await import("../src/core/schema/index")

      const customNullToUndef = Schema.Null.pipe(
        Schema.decodeTo(Schema.Undefined, {
          decode: SchemaGetter.transform(() => undefined),
          encode: SchemaGetter.transform(() => null),
        })
      )

      const Payload = Schema.Struct({
        optStr: Schema.optional(Schema.String),
        optKeyStr: Schema.optionalKey(Schema.String),
        undefOrStr: Schema.UndefinedOr(Schema.String),
        defaultStr: Schema.String.pipe(Schema.withDecodingDefault(Effect.succeed("fallback"))),
        optionFromOpt: Schema.OptionFromOptional(Schema.String),
        optEncoded: Schema.optional(Schema.NumberFromString),
        tupleOpt: Schema.Tuple([Schema.String, Schema.optional(Schema.Int)]),
        undefOnly: Schema.Undefined,
        optUndefOnly: Schema.optional(Schema.Undefined),
        nullOrStr: Schema.NullOr(Schema.String),
        optNullOrStr: Schema.optional(Schema.NullOr(Schema.String)),
        optionFromOptNull: Schema.OptionFromOptionalNullOr(Schema.String),
        voidField: Schema.Void,
        customNull: customNullToUndef,
      })

      const doc = HeraOpenApi.document({
        info: { title: "Wire", version: "1.0.0" },
        operations: [
          {
            operationId: "checkWire",
            method: "POST",
            path: "/v1/wire",
            query: Schema.Struct({
              cursor: Schema.optional(Schema.String),
              limit: Schema.optional(Schema.NumberFromString),
            }),
            body: Payload,
            responses: {
              "200": { description: "ok", schema: ItemClass },
            },
          },
        ],
      })

      const post = doc.paths["/v1/wire"]?.post
      expect(post?.parameters).toEqual([
        { name: "cursor", in: "query", required: false, schema: { type: "string" } },
        { name: "limit", in: "query", required: false, schema: { type: "string" } },
      ])

      const bodySchema = post?.requestBody?.content["application/json"]?.schema as {
        readonly properties: Record<string, unknown>
        readonly required: ReadonlyArray<string>
      }
      expect(bodySchema.required).toEqual([
        "undefOrStr",
        "tupleOpt",
        "undefOnly",
        "nullOrStr",
        "voidField",
        "customNull",
      ])

      const rejectsNull: ReadonlyArray<readonly [string, Schema.Top, unknown]> = [
        ["optStr", Schema.Struct({ v: Schema.optional(Schema.String) }), { v: null }],
        ["optKeyStr", Schema.Struct({ v: Schema.optionalKey(Schema.String) }), { v: null }],
        ["undefOrStr", Schema.Struct({ v: Schema.UndefinedOr(Schema.String) }), { v: null }],
        ["defaultStr", Schema.Struct({ v: Schema.String.pipe(Schema.withDecodingDefault(Effect.succeed("x"))) }), { v: null }],
        ["optionFromOpt", Schema.Struct({ v: Schema.OptionFromOptional(Schema.String) }), { v: null }],
        ["optEncoded", Schema.Struct({ v: Schema.optional(Schema.NumberFromString) }), { v: null }],
        ["tupleOpt", Schema.Tuple([Schema.String, Schema.optional(Schema.Int)]), ["a", null]],
        ["undefOnly", Schema.Struct({ v: Schema.Undefined }), { v: null }],
        ["optUndefOnly", Schema.Struct({ v: Schema.optional(Schema.Undefined) }), { v: null }],
      ]
      for (const [field, fieldSchema, sample] of rejectsNull) {
        expect(Result.isFailure(HeraSchema.decodeResult(fieldSchema)(sample)), field).toBe(true)
        expect(countNullArms(bodySchema.properties[field]), field).toBe(0)
      }
      expect(bodySchema.properties["undefOnly"]).toEqual({ not: {} })
      expect(bodySchema.properties["optUndefOnly"]).toEqual({ not: {} })

      const acceptsNull: ReadonlyArray<readonly [string, Schema.Top, unknown]> = [
        ["nullOrStr", Schema.Struct({ v: Schema.NullOr(Schema.String) }), { v: null }],
        ["optNullOrStr", Schema.Struct({ v: Schema.optional(Schema.NullOr(Schema.String)) }), { v: null }],
        ["optionFromOptNull", Schema.Struct({ v: Schema.OptionFromOptionalNullOr(Schema.String) }), { v: null }],
        ["voidField", Schema.Struct({ v: Schema.Void }), { v: null }],
        ["customNull", Schema.Struct({ v: customNullToUndef }), { v: null }],
      ]
      for (const [field, fieldSchema, sample] of acceptsNull) {
        expect(Result.isSuccess(HeraSchema.decodeResult(fieldSchema)(sample)), field).toBe(true)
        expect(countNullArms(bodySchema.properties[field]), field).toBe(1)
      }

      expect(Result.isFailure(HeraSchema.decodeResult(ItemClass)({ id: "1", note: null }))).toBe(true)
      const itemEncoded = doc.components.schemas["ItemClassEncoded"] as {
        readonly properties: Record<string, unknown>
        readonly required: ReadonlyArray<string>
      }
      expect(itemEncoded.required).toEqual(["id"])
      expect(itemEncoded.properties["note"]).toEqual({ type: "string" })
    })

    // admits: algorithmic: Effect's internal bodyOwners WeakMap suffixes duplicate identifiers as Inner_1
    // if context variants rebuild separate AST bodies, and recursive Suspend thunks loop infinitely if
    // memoization is ordered after recursion; neither is visible to static type or lint checks.
    it("deduplicates a shared identified schema across optionalKey, optional and required fields without _1 suffixing and resolves recursive suspend optional fields", () => {
      const Inner = Schema.Struct({ label: Schema.optional(Schema.String) }).annotate({ identifier: "Inner" })
      interface TreeNode {
        readonly id: string
        readonly parent?: TreeNode | undefined
      }
      const TreeNodeSchema: Schema.Codec<TreeNode> = Schema.Struct({
        id: Schema.String,
        parent: Schema.optional(Schema.suspend(() => TreeNodeSchema)),
      }).annotate({ identifier: "TreeNode" })

      const doc = HeraOpenApi.document({
        info: { title: "Shared", version: "1.0.0" },
        operations: [
          {
            operationId: "optKeyFirst",
            method: "POST",
            path: "/v1/first",
            body: Schema.Struct({
              optKey: Schema.optionalKey(Inner),
              opt: Schema.optional(Inner),
              req: Inner,
              tree: TreeNodeSchema,
            }),
            responses: { "200": { description: "ok" } },
          },
          {
            operationId: "reqFirst",
            method: "POST",
            path: "/v1/second",
            body: Schema.Struct({
              req: Inner,
              opt: Schema.optional(Inner),
              optKey: Schema.optionalKey(Inner),
            }),
            responses: { "200": { description: "ok" } },
          },
        ],
      })

      expect(Object.keys(doc.components.schemas)).toEqual(["Inner", "TreeNode"])
      expect(doc.components.schemas["Inner"]).toEqual({
        type: "object",
        properties: { label: { type: "string" } },
        additionalProperties: true,
      })
      expect(doc.components.schemas["TreeNode"]).toEqual({
        type: "object",
        properties: {
          id: { type: "string" },
          parent: { $ref: "#/components/schemas/TreeNode" },
        },
        required: ["id"],
        additionalProperties: true,
      })
    })

    // admits: algorithmic: unwrapping an annotated optional Union directly onto an identified member would
    // either leak field-local descriptions into components.schemas or drop annotate/annotateKey metadata.
    it("preserves field and union annotations on Schema.optional without mutating shared component definitions", () => {
      const Tag = Schema.Struct({ name: Schema.String }).annotate({ identifier: "Tag" })
      const doc = HeraOpenApi.document({
        info: { title: "Annotations", version: "1.0.0" },
        operations: [
          {
            operationId: "createTagged",
            method: "POST",
            path: "/v1/tagged",
            body: Schema.Struct({
              plain: Tag,
              viaUnionAnnotate: Schema.optional(Tag).annotate({ description: "union-level description" }),
              viaKeyAnnotate: Schema.optional(Tag).annotateKey({ description: "key-level description" }),
            }),
            responses: { "200": { description: "ok" } },
          },
        ],
      })

      expect(Object.keys(doc.components.schemas)).toEqual(["Tag"])
      expect(doc.components.schemas["Tag"]).toEqual({
        type: "object",
        properties: { name: { type: "string" } },
        required: ["name"],
        additionalProperties: true,
      })
      const props = (
        doc.paths["/v1/tagged"]?.post?.requestBody?.content["application/json"]?.schema as {
          readonly properties: Record<string, unknown>
        }
      ).properties
      expect(countNullArms(props)).toBe(0)
      expect(JSON.stringify(props["viaUnionAnnotate"])).toContain("union-level description")
      expect(JSON.stringify(props["viaKeyAnnotate"])).toContain("key-level description")
    })
  })
})
