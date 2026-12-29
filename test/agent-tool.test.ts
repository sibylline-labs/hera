import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context"
import { createRegistry, Harness, MemoryStorage } from "@earendil-works/pi-durable"
import * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"
import { describe, expect, it } from "vitest"
import { HeraError } from "../src/core/errors/index.js"
import { HeraAgentEgress } from "../src/server/agent/egress/egress.js"
import { HeraAgentMeter } from "../src/server/agent/egress/meter.js"
import { agentTool } from "../src/server/agent/tool/agent-tool.js"
import { toolParameters, toRegistration } from "../src/server/agent/tool/registration.js"
import { HeraAgentTest, type HeraAgentScriptStep } from "../src/testing/agent/index.js"

const ctx = BACKGROUND_CONTEXT
const Lookup = Schema.Struct({ key: Schema.String })

function lookupTool(calls: Array<{ callId: string; key: string }>) {
  return agentTool({
    name: "lookup",
    description: "Look up a value.",
    input: Lookup,
    execute: ({ key }, { callId }) =>
      Effect.sync(() => {
        calls.push({ callId, key })
        return `${key}=v`
      }),
  })
}

/** One Pi run over a scripted model through Hera's egress; answers the tool results Pi recorded. */
async function run(steps: ReadonlyArray<HeraAgentScriptStep>, tool: ReturnType<typeof lookupTool>) {
  const models = HeraAgentEgress.make({
    config: { accountId: "acct", gateway: "gw", apiKey: "k" },
    metadata: { tenant: "org_t", agent: "probe", service: "test" },
    model: { id: "gemma-4-26b-a4b-it" },
    meter: HeraAgentMeter.memory(),
    upstream: HeraAgentTest.script(steps),
  })
  const registry = createRegistry()
  registry.install({ name: "probe", sections: [], tools: [toRegistration(tool)] })
  const harness = await Harness.open(new MemoryStorage(), { models, registry }, ctx)
  const root = await harness.root(ctx, { agent: { model: { provider: "google", modelId: "gemma-4-26b-a4b-it" } } })
  const settled = await (await root.submit({ type: "input", content: "go" }, ctx)).wait(ctx)
  const page = await root.entries({ order: "ascending" }, 100, undefined, ctx)
  const results = page.items
    .flatMap((e) => e.model ?? [])
    .filter((m) => m.role === "toolResult")
    .map((m) => ({ id: m.toolCallId, isError: m.isError, text: m.content.map((c) => (c.type === "text" ? c.text : "")).join("") }))
  await harness.close(ctx)
  return { status: settled.status, results }
}

describe("Hera.agentTool", () => {
  // admits: Pi coerces {key:3} to {key:"3"} before execute; only a decode of the raw args can refuse it.
  it("rejects a Pi-coerced input ({key:3} against a string schema) without running the handler", async () => {
    const calls: Array<{ callId: string; key: string }> = []
    const { status, results } = await run(
      [HeraAgentTest.toolCall("lookup", { key: 3 }), HeraAgentTest.toolCall("lookup", { key: "alpha" }), HeraAgentTest.text("done")],
      lookupTool(calls)
    )
    expect(status).toBe("done")
    expect(calls).toEqual([{ callId: "call_1_0", key: "alpha" }])
    expect(results[0]).toMatchObject({ id: "call_0_0", isError: true })
    expect(results[0]?.text).toContain("agent_tool_input_invalid")
    expect(results[1]).toEqual({ id: "call_1_0", isError: false, text: "alpha=v" })
  })

  // admits: the Pi default (replay "unsafe") silently leaking in, or the callId not reaching the handler.
  it("defaults to replay safe, offers the Effect JSON Schema, and passes the callId", () => {
    const tool = lookupTool([])
    expect(tool.replay).toBe("safe")
    const registration = toRegistration(tool)
    expect(registration.replay).toBe("safe")
    expect(registration.parameters).toEqual(Schema.toJsonSchemaDocument(Lookup).schema)
    expect(toolParameters(tool)).toMatchObject({ type: "object", required: ["key"] })
  })

  // admits: a handler's typed failure text leaking to the model or logs.
  it("maps a typed handler failure to an error result naming only its tag and code", async () => {
    const LookupMissing = HeraError.define("LookupMissing", { code: "not_found", fields: { secret: Schema.String } })
    const failing = agentTool({
      name: "lookup",
      description: "d",
      input: Lookup,
      execute: () => Effect.fail(new LookupMissing({ secret: "do-not-leak" })),
    })
    const { results } = await run([HeraAgentTest.toolCall("lookup", { key: "a" }), HeraAgentTest.text("done")], failing as ReturnType<typeof lookupTool>)
    expect(results[0]).toEqual({ id: "call_0_0", isError: true, text: "tool failed: LookupMissing (not_found)" })
  })

  // admits: a name Gemini function declarations refuse surfacing at the first model request, mid-run, instead of at module init.
  it("refuses an invalid tool name at declaration", () => {
    expect(() => agentTool({ name: "bad name", description: "d", input: Lookup, execute: () => Effect.succeed("") })).toThrow(/valid tool name/)
  })

  // admits: integration: toolParameters wire-AST Undefined normalization, prepareArguments strict decode,
  // and Pi Harness tool validation must agree on null rejection vs acceptance across optional, default,
  // Option, Class, Tuple, NullOr, Void and custom Null codecs; JSON Schema emission and Pi dispatch are untyped runtime behaviors.
  it("omits { type: \"null\" } in toolParameters wherever prepareArguments refuses null, and keeps a single { type: \"null\" } where prepareArguments and Pi accept null", async () => {
    const { SchemaGetter } = await import("effect")

    class NoteClass extends Schema.Class<NoteClass>("NoteClass")({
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
      noteItem: Schema.optional(NoteClass),
      nullOrStr: Schema.NullOr(Schema.String),
      optNullOrStr: Schema.optional(Schema.NullOr(Schema.String)),
      optionFromOptNull: Schema.OptionFromOptionalNullOr(Schema.String),
      voidField: Schema.Void,
      customNull: customNullToUndef,
    })

    const wireTool = agentTool({
      name: "check_wire",
      description: "Validate wire optionality.",
      input: Payload,
      execute: () => Effect.succeed("ok"),
    })
    const params = toolParameters(wireTool) as {
      readonly properties: Record<string, unknown>
      readonly required: ReadonlyArray<string>
      readonly $defs?: Record<string, unknown>
    }

    expect(params.required).toEqual([
      "undefOrStr",
      "tupleOpt",
      "undefOnly",
      "nullOrStr",
      "voidField",
      "customNull",
    ])

    const rejectsNull: ReadonlyArray<readonly [string, Schema.ConstraintDecoder<unknown>, unknown]> = [
      ["optStr", Schema.Struct({ v: Schema.optional(Schema.String) }), { v: null }],
      ["optKeyStr", Schema.Struct({ v: Schema.optionalKey(Schema.String) }), { v: null }],
      ["undefOrStr", Schema.Struct({ v: Schema.UndefinedOr(Schema.String) }), { v: null }],
      ["defaultStr", Schema.Struct({ v: Schema.String.pipe(Schema.withDecodingDefault(Effect.succeed("x"))) }), { v: null }],
      ["optionFromOpt", Schema.Struct({ v: Schema.OptionFromOptional(Schema.String) }), { v: null }],
      ["optEncoded", Schema.Struct({ v: Schema.optional(Schema.NumberFromString) }), { v: null }],
      ["tupleOpt", Schema.Tuple([Schema.String, Schema.optional(Schema.Int)]), ["a", null]],
      ["undefOnly", Schema.Struct({ v: Schema.Undefined }), { v: null }],
      ["optUndefOnly", Schema.Struct({ v: Schema.optional(Schema.Undefined) }), { v: null }],
      ["noteItem", Schema.Struct({ v: Schema.optional(NoteClass) }), { v: { id: "1", note: null } }],
    ]
    for (const [field, fieldSchema, sample] of rejectsNull) {
      const reg = toRegistration(agentTool({ name: `rej_${field}`, description: "d", input: fieldSchema, execute: () => Effect.succeed("ok") }))
      expect(() => reg.prepareArguments?.(sample), field).toThrow(/agent_tool_input_invalid/)
      expect(countNullArms(params.properties[field]), field).toBe(0)
    }
    expect(params.properties["undefOnly"]).toEqual({ not: {} })
    expect(params.properties["optUndefOnly"]).toEqual({ not: {} })
    const noteEncoded = params.$defs?.["NoteClassEncoded"] as {
      readonly properties: Record<string, unknown>
      readonly required: ReadonlyArray<string>
    }
    expect(noteEncoded.required).toEqual(["id"])
    expect(noteEncoded.properties["note"]).toEqual({ type: "string" })

    const acceptsNull: ReadonlyArray<readonly [string, Schema.ConstraintDecoder<unknown>, unknown]> = [
      ["nullOrStr", Schema.Struct({ v: Schema.NullOr(Schema.String) }), { v: null }],
      ["optNullOrStr", Schema.Struct({ v: Schema.optional(Schema.NullOr(Schema.String)) }), { v: null }],
      ["optionFromOptNull", Schema.Struct({ v: Schema.OptionFromOptionalNullOr(Schema.String) }), { v: null }],
      ["voidField", Schema.Struct({ v: Schema.Void }), { v: null }],
      ["customNull", Schema.Struct({ v: customNullToUndef }), { v: null }],
    ]
    for (const [field, fieldSchema, sample] of acceptsNull) {
      const reg = toRegistration(agentTool({ name: `acc_${field}`, description: "d", input: fieldSchema, execute: () => Effect.succeed("ok") }))
      expect(reg.prepareArguments?.(sample), field).toEqual(sample)
      expect(countNullArms(params.properties[field]), field).toBe(1)
    }

    const seen: Array<unknown> = []
    const harnessTool = agentTool({
      name: "nullable_probe",
      description: "Probe null handling in Pi.",
      input: Schema.Struct({
        opt: Schema.optional(Schema.String),
        nullOr: Schema.NullOr(Schema.String),
        optNullOr: Schema.optional(Schema.NullOr(Schema.String)),
      }),
      execute: (input) =>
        Effect.sync(() => {
          seen.push(input)
          return "accepted"
        }),
    })
    const { status, results } = await run(
      [
        HeraAgentTest.toolCall("nullable_probe", { opt: null, nullOr: null }),
        HeraAgentTest.toolCall("nullable_probe", { nullOr: null, optNullOr: null }),
        HeraAgentTest.text("done"),
      ],
      harnessTool as unknown as ReturnType<typeof lookupTool>
    )
    expect(status).toBe("done")
    expect(seen).toEqual([{ nullOr: null, optNullOr: null }])
    expect(results[0]).toMatchObject({ id: "call_0_0", isError: true })
    expect(results[0]?.text).toContain("agent_tool_input_invalid")
    expect(results[1]).toEqual({ id: "call_1_0", isError: false, text: "accepted" })
  })

  // admits: algorithmic: Effect's internal bodyOwners WeakMap suffixes duplicate identifiers as Inner_1
  // if context variants rebuild separate AST bodies, and recursive Suspend thunks loop infinitely if
  // memoization is ordered after recursion; neither is visible to static type or lint checks.
  it("deduplicates shared identified schemas in toolParameters $defs without _1 suffixing and resolves recursive suspend optional fields", () => {
    const Inner = Schema.Struct({ label: Schema.optional(Schema.String) }).annotate({ identifier: "Inner" })
    interface TreeNode {
      readonly id: string
      readonly parent?: TreeNode | undefined
    }
    const TreeNodeSchema: Schema.Codec<TreeNode> = Schema.Struct({
      id: Schema.String,
      parent: Schema.optional(Schema.suspend(() => TreeNodeSchema)),
    }).annotate({ identifier: "TreeNode" })

    const tool = agentTool({
      name: "shared_defs",
      description: "d",
      input: Schema.Struct({
        optKey: Schema.optionalKey(Inner),
        opt: Schema.optional(Inner),
        req: Inner,
        viaUnionAnnotate: Schema.optional(Inner).annotate({ description: "union-level description" }),
        viaKeyAnnotate: Schema.optional(Inner).annotateKey({ description: "key-level description" }),
        tree: TreeNodeSchema,
      }),
      execute: () => Effect.succeed("ok"),
    })

    const params = toolParameters(tool) as {
      readonly properties: Record<string, unknown>
      readonly required: ReadonlyArray<string>
      readonly $defs: Record<string, unknown>
    }
    expect(Object.keys(params.$defs).sort()).toEqual(["Inner", "TreeNode"])
    expect(params.$defs["Inner"]).toEqual({
      type: "object",
      properties: { label: { type: "string" } },
      additionalProperties: true,
    })
    expect(params.$defs["TreeNode"]).toEqual({
      type: "object",
      properties: {
        id: { type: "string" },
        parent: { $ref: "#/$defs/TreeNode" },
      },
      required: ["id"],
      additionalProperties: true,
    })
    expect(JSON.stringify(params)).not.toContain('"type":"null"')
    expect(JSON.stringify(params.properties["viaUnionAnnotate"])).toContain("union-level description")
    expect(JSON.stringify(params.properties["viaKeyAnnotate"])).toContain("key-level description")
  })

  // admits: boundary-io: dynamic RegExp values with flags outside /^[dg]*uy?$/ bypass literal ast-grep lint
  // and are silently dropped by Effect Schema.toJsonSchemaDocument unless refused at the Hera.agentTool boundary.
  it("refuses unexportable Schema.isPattern flags in Hera.agentTool while exporting /u patterns", () => {
    const withPattern = (flags: string) =>
      Schema.Struct({ code: Schema.String.pipe(Schema.check(Schema.isPattern(new RegExp("^[a-z]+$", flags)))) })

    for (const badFlags of ["", "i", "iu"]) {
      expect(() =>
        agentTool({ name: "check_pattern", description: "d", input: withPattern(badFlags), execute: () => Effect.succeed("ok") })
      ).toThrow(/Hera\.agentTool: "check_pattern".*isPattern.*u flag/)
      expect(() =>
        toolParameters({ name: "check_pattern", description: "d", input: withPattern(badFlags), replay: "safe", execute: () => Effect.succeed("ok") } as never)
      ).toThrow(/Hera\.agentTool: "check_pattern".*isPattern.*u flag/)
    }

    for (const goodFlags of ["u", "gu"]) {
      const tool = agentTool({ name: "check_pattern", description: "d", input: withPattern(goodFlags), execute: () => Effect.succeed("ok") })
      expect(JSON.stringify(toolParameters(tool))).toContain('"pattern":"^[a-z]+$"')
    }
  })
})
