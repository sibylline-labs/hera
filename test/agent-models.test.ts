import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import type { ProviderStreams, SimpleStreamOptions } from "@earendil-works/pi-ai"
import { googleGenerativeAIApi } from "@earendil-works/pi-ai/api/google-generative-ai.lazy"
import { normalizeContext } from "@earendil-works/pi-ai/utils/transcript"
import * as Effect from "effect/Effect"
import * as Redacted from "effect/Redacted"
import { build } from "esbuild"
import { describe, expect, it } from "vitest"
import { HeraConfig } from "../src/core/config/index.js"
import { HeraAgentEgress } from "../src/server/agent/egress/egress.js"
import { HeraAgentMeter } from "../src/server/agent/egress/meter.js"
import { HERA_AGENT_RUN_MODELS_TABLE, runModels } from "../src/server/agent/host/run-models.js"
import {
  type HeraAgentModel,
  HeraAgentModelDial,
  type HeraAgentModelDialOptions,
  HeraAgentModels,
  type HeraAgentRunModel,
  HeraModelTiers,
  type HeraTierModel,
} from "../src/server/agent/models/index.js"
import { HeraAgentTest } from "../src/testing/agent/index.js"
import { HeraTest } from "../src/testing/index.js"

const GEMMA: HeraAgentModel = { id: "gemma-4-26b-a4b-it" }

const run = <A>(effect: Effect.Effect<A>) => HeraTest.runTest(effect, HeraTest.layer())

/** Reads through the real managed-variable reader, as Logfire would serve these variables; a name not given is a 404. */
const logfire = (values: Readonly<Record<string, unknown>>) => {
  const fetch = (async (url: string | URL) => {
    const name = new URL(url).pathname.split("/")[3] ?? ""
    if (!Object.hasOwn(values, name)) return new Response("{}", { status: 404 })
    return Response.json({ latest_version: { serialized_value: JSON.stringify(values[name]) } })
  }) as unknown as typeof globalThis.fetch
  return HeraConfig.managedVariables({ token: Redacted.make("read-key"), base: "https://lf.test", fetch })
}
const dial = (code: Partial<HeraAgentModelDialOptions> = {}) => HeraAgentModelDial.make({ name: "agents_test_model", ...code })
const dialled = (value: unknown, code: Partial<HeraAgentModelDialOptions> = {}, tiers?: unknown) =>
  run(dial(code).read(logfire({ agents_test_model: value, ...(tiers === undefined ? {} : { [HeraModelTiers.variable]: tiers }) })))

describe("HeraAgentModelDial", () => {
  const neon = { id: "gemini-4-neon", thinkingLevel: "low" }
  const medium: HeraTierModel = { tier: "flash", effort: "medium" }

  // admits: algorithmic: a wrong inheritance branch runs a model at a level it refuses, or silently without thinking.
  it.each<[string, unknown, Partial<HeraAgentModelDialOptions>, HeraAgentRunModel]>([
    ["an id over a default with no level", "gemini-helium", {}, { id: "gemini-helium", thinkingLevel: "low", fallback: neon } as HeraAgentRunModel],
    ["an id that has the default's level", "gemini-future-test", { model: medium }, { id: "gemini-future-test", thinkingLevel: "medium", fallback: neon } as HeraAgentRunModel],
    ["an id without the default's level", "gemma-4-26b-a4b-it", { model: medium }, { id: "gemma-4-26b-a4b-it", fallback: neon } as HeraAgentRunModel],
    ["an id that is also the fallback's, which leaves no fallback", "gemini-4-neon", {}, { id: "gemini-4-neon", thinkingLevel: "low", fallback: null }],
    ["the default's own id", "gemini-helium", { model: medium }, { id: "gemini-helium", thinkingLevel: "medium", fallback: neon } as HeraAgentRunModel],
    ["a tier, at the default's effort", { tier: "frontier" }, { model: medium }, { id: "gemini-4-carbon", thinkingLevel: "medium", fallback: neon } as HeraAgentRunModel],
    ["a tier as the fallback", { id: "gemma-4-26b-a4b-it", fallback: { tier: "flash", effort: "high" } }, {}, { id: "gemma-4-26b-a4b-it", fallback: { id: "gemini-helium", thinkingLevel: "high" } }],
    ["a level in Google's case", { id: "gemini-helium", thinking: "HIGH" }, { fallback: null }, { id: "gemini-helium", thinkingLevel: "high", fallback: null }],
    ["a dialled fallback", { id: "gemini-helium", thinking: "low", fallback: { id: "gemini-4-neon", thinking: "high" } }, {}, { id: "gemini-helium", thinkingLevel: "low", fallback: { id: "gemini-4-neon", thinkingLevel: "high" } }],
    ["a dialled null fallback", { id: "gemini-helium", fallback: null }, {}, { id: "gemini-helium", thinkingLevel: "low", fallback: null }],
  ])("reads %s", async (_label, value, code, model) => {
    expect(await dialled(value, code)).toEqual({ model, source: "variable", tiers: "absent" })
  })

  // admits: algorithmic: a pattern slip would let a banned id or a path segment reach the gateway URL.
  it("answers the whole code default for a refused id, level or shape", async () => {
    const refusedIds = [
      "", "gemini-", "gemini-2.5-flash", "gemini-2.5-flash-001", "gemini-2.5-flash-lite", "Gemini-helium", "gemini-Helium", " gemini-helium",
      "gemini-../secrets", "gemini-a/b", "gemini-a?b", "gemini-a b", "gemini-a\n", "models/gemini-helium", "claude-opus", "gemini-4-argon", "gemini-4-argon-001", `gemini-${"a".repeat(65)}`,
    ]
    const refused = [
      ...refusedIds,
      { id: "gemini-helium", thinking: "turbo" },
      { id: "gemini-helium", thinking: "off" },
      { id: "gemini-4-neon", thinking: "minimal" },
      { id: "gemini-helium", fallback: "gemini-2.5-flash" },
      { id: "gemini-helium", fallback: "gemini-4-argon" },
      { tier: "turbo" },
      { thinking: "low" },
      7,
      null,
    ]
    for (const value of refused) {
      expect(await dialled(value, { model: medium }), JSON.stringify(value)).toEqual({
        model: { id: "gemini-helium", thinkingLevel: "medium", fallback: neon }, source: "invalid", tiers: "absent",
      })
    }
    for (const id of refusedIds) expect(HeraAgentModels.isAllowed(id), id).toBe(false)
  })

  // admits: algorithmic: the default name must match the variables consumers already publish.
  it("derives a snake_case variable name without the agent's version", () => {
    expect(["support.triage@2", "supportSession@1", "fixture", "--A b--"].map(HeraAgentModelDial.variableName)).toEqual([
      "agents_support_triage_model", "agents_support_session_model", "agents_fixture_model", "agents_a_b_model",
    ])
    const refused = expect.objectContaining({ code: "agent_model_refused", field: "modelVariable" })
    expect(() => HeraAgentModelDial.variableName("@1")).toThrow(refused)
    expect(() => HeraAgentModelDial.make({ name: "Agents-Model" })).toThrow(refused)
  })

  // admits: boundary-io: the tier table is the one place a model is named, so a value it ignores, or one bad id that discards the others, strands every agent on the old model.
  it("resolves the code's tiers through the tier table, refusing a bad id for its own tier alone", async () => {
    const read = (tiers: unknown) => run(dial({ model: medium }).read(logfire({ [HeraModelTiers.variable]: tiers })))
    expect(await read({ flash: "gemini-future-a", general: "gemini-future-b" })).toEqual({
      model: { id: "gemini-future-a", thinkingLevel: "medium", fallback: { id: "gemini-future-b", thinkingLevel: "low" } },
      source: "absent", tiers: "variable",
    })
    expect(await read({ flash: "gemini-4-argon", general: "gemini-future-b" })).toEqual({
      model: { id: "gemini-helium", thinkingLevel: "medium", fallback: { id: "gemini-future-b", thinkingLevel: "low" } },
      source: "absent", tiers: "invalid",
    })
    expect(await read("gemini-future-a")).toMatchObject({ model: { id: "gemini-helium" }, tiers: "invalid" })
  })

  // admits: algorithmic: an effort sent as a level the model refuses is a 400 on every request of that tier.
  it("maps an effort to the nearest level the tier's model has", () => {
    const flash = (id: "gemma-4-26b-a4b-it" | "gemini-helium") => (effort: HeraTierModel["effort"]) =>
      HeraModelTiers.resolve({ tier: "flash", effort }, { flash: id, general: id, frontier: id }).thinkingLevel
    const efforts = ["low", "medium", "high"] as const
    expect(efforts.map(flash("gemma-4-26b-a4b-it"))).toEqual(["minimal", "minimal", "high"])
    expect(efforts.map(flash("gemini-helium"))).toEqual(["low", "medium", "high"])
  })

  // admits: algorithmic: a fallback on the primary's tier shares its quota and its outage, and the egress never re-issues on the same model.
  it("falls back to another tier by default, and refuses the primary's own", () => {
    const fallbackOf = (model: HeraTierModel) => dial({ model }).model.fallback?.id
    expect((["flash", "general", "frontier"] as const).map((tier) => fallbackOf({ tier, effort: "high" }))).toEqual(["gemini-4-neon", "gemini-helium", "gemini-4-neon"])
    expect(() => dial({ model: medium, fallback: { tier: "flash", effort: "low" } })).toThrow(expect.objectContaining({ code: "agent_model_refused", field: "fallback" }))
  })

  // admits: boundary-io: one Pi import anywhere in the graph would force the Pi peers on a Worker that runs no agent.
  it("bundles with no Pi package", async () => {
    const { metafile } = await build({
      entryPoints: [join(import.meta.dirname, "../src/server/agent/models/index.ts")],
      bundle: true, write: false, metafile: true, format: "esm", platform: "neutral", mainFields: ["module", "main"], logLevel: "error",
    })
    const inputs = Object.keys(metafile.inputs)
    expect(inputs.some((path) => path.includes("node_modules/effect/"))).toBe(true)
    expect(inputs.filter((path) => /node_modules\/(@earendil-works|agents)\//.test(path))).toEqual([])
  })
})

describe("the stored run models", () => {
  // admits: boundary-io: a run accepted by an older version is pinned to a fallback this one refuses; throwing on it strands the run.
  it("keeps a pin whose fallback is no longer allowed, without the fallback, and refuses one whose model is not", () => {
    const db = new DatabaseSync(":memory:")
    const pins = runModels({
      exec: (query, ...bindings) => {
        const rows = db.prepare(query).all(...(bindings as never[])) as Array<Record<string, unknown>>
        return { toArray: () => rows }
      },
    })
    const argon = { id: "gemini-4-argon", thinkingLevel: "low" } as const
    const helium = { id: "gemini-helium", thinkingLevel: "medium" } as const
    pins.pin("1", "a", { ...helium, fallback: null })
    pins.pin("1", "b", { ...helium, fallback: null })
    const store = db.prepare(`UPDATE ${HERA_AGENT_RUN_MODELS_TABLE} SET model = ? WHERE operation_id = ?`)
    store.run(JSON.stringify({ ...helium, fallback: argon }), "a")
    store.run(JSON.stringify({ ...argon, fallback: null }), "b")
    expect(pins.get("1", "a")).toEqual({ ...helium, fallback: null })
    expect(() => pins.get("1", "b")).toThrow(expect.objectContaining({ code: "agent_model_refused", field: "id" }))
  })
})

const user = { role: "user" as const, content: "hi", timestamp: 0 }

function egress(upstream: ProviderStreams, runModelFor?: () => Promise<HeraAgentRunModel | undefined>) {
  const meter = HeraAgentMeter.memory()
  const models = HeraAgentEgress.make({
    config: { accountId: "acct", gateway: "gw", apiKey: Redacted.make("test-key") },
    metadata: { tenant: "org_1", agent: "probe", service: "svc" },
    model: GEMMA,
    meter,
    upstream,
    runModelFor,
  })
  const send = (id: string, context = normalizeContext({ messages: [user] }), options?: SimpleStreamOptions) =>
    models.streamSimple(models.getModel("google", id)!, context, options).result()
  return { meter, models, send }
}

type Payload = { readonly config: { readonly thinkingConfig: unknown }; readonly contents: ReadonlyArray<{ readonly parts: ReadonlyArray<Record<string, unknown>> }> }

/** The payload pi-ai's real Google adapter would send for a run on `model`; stopped before any network. */
async function wire(model: HeraAgentModel, context?: Parameters<ReturnType<typeof egress>["send"]>[1], options?: SimpleStreamOptions): Promise<Payload> {
  let sent: unknown
  const google = googleGenerativeAIApi()
  const { send } = egress(
    {
      stream: google.stream,
      streamSimple: (m, c, o) =>
        google.streamSimple(m, c, {
          ...o,
          onPayload: async (payload, pm) => {
            sent = (await o?.onPayload?.(payload, pm)) ?? payload
            throw new Error("stop before the network")
          },
        }),
    },
    async () => ({ ...model, fallback: null })
  )
  await send(GEMMA.id, context, options)
  return sent as Payload
}

describe("a session with no pin at the egress", () => {
  // admits: integration: a session stored under an earlier default names a model this host never registered (Pi then fails the run), and one registered later must run at its own level.
  it("resolves every catalogued model, and runs a registered one at the level it was registered with", async () => {
    const levels: Array<string | undefined> = []
    const inner = HeraAgentTest.script([HeraAgentTest.text("ok")])
    const { models, send } = egress({ stream: inner.stream, streamSimple: (m, c, o) => (levels.push(o?.reasoning), inner.streamSimple(m, c, o)) })
    for (const id of HeraAgentModels.ids) expect(models.getModel("google", id)?.id).toBe(id)
    models.register({ id: "gemini-4-hydrogen", thinkingLevel: "high" })
    await send("gemini-4-hydrogen")
    expect(levels).toEqual(["high"])
  })
})

describe("a pinned run at the egress", () => {
  // admits: integration: the pin must replace the requested model, level and fallback together, and the meter must bill the model that ran.
  it("runs, falls back and meters on the run's own models, not the session's", async () => {
    const seen: Array<string> = []
    const inner = (id: string) => HeraAgentTest.script([id === "gemini-future-test" ? HeraAgentTest.fail("503") : HeraAgentTest.text("ok")])
    const { meter, send } = egress(
      {
        stream: (m, c, o) => inner(m.id).stream(m, c, o),
        streamSimple: (m, c, o) => {
          seen.push(`${m.id}@${o?.reasoning}`)
          return inner(m.id).streamSimple(m, c, o)
        },
      },
      async () => ({ id: "gemini-future-test", thinkingLevel: "medium", fallback: { id: "gemini-helium", thinkingLevel: "high" } })
    )
    await send(GEMMA.id, undefined, { reasoning: "low" })
    expect(seen).toEqual(["gemini-future-test@medium", "gemini-helium@high"])
    expect(meter.rows().at(-1)?.model).toBe("gemini-helium")
  })

  // admits: integration: an unreadable pin must fail the request, never run the session's model instead.
  it("sends nothing when the pin cannot be read", async () => {
    let sent = 0
    const inner = HeraAgentTest.script([HeraAgentTest.text("ok")])
    const { send } = egress(
      { stream: inner.stream, streamSimple: (m, c, o) => (sent++, inner.streamSimple(m, c, o)) },
      () => Promise.reject(new Error("storage"))
    )
    expect((await send(GEMMA.id)).stopReason).toBe("error")
    expect(sent).toBe(0)
  })

  // admits: boundary-io: pi-ai picks the wire format from a version number in the id, so `gemini-helium` went out as `thinkingBudget: -1` at every level.
  it("sends the discrete level for an id pi-ai does not recognise, after the caller's own payload hook", async () => {
    for (const id of ["gemini-helium", "gemini-future-test", "gemini-4-neon"] as const) {
      expect((await wire({ id, thinkingLevel: "medium" })).config.thinkingConfig, id).toEqual({ includeThoughts: true, thinkingLevel: "MEDIUM" })
    }
    expect((await wire({ id: "gemini-2.5-pro", thinkingLevel: "low" })).config.thinkingConfig).toEqual({ includeThoughts: true, thinkingBudget: 2048 })
    let hooked = false
    const onPayload: SimpleStreamOptions["onPayload"] = (payload) => {
      hooked = true
      return payload
    }
    expect((await wire({ id: "gemini-helium", thinkingLevel: "minimal" }, undefined, { onPayload })).config.thinkingConfig).toEqual({ includeThoughts: true, thinkingLevel: "MINIMAL" })
    expect(hooked).toBe(true)
  })

  // admits: boundary-io: pi-ai drops another model's signatures and Gemini answers 400 to an unsigned tool-call turn, so a session moved to a dialled model would always land on its fallback.
  it("signs the tool calls another model wrote and leaves the model's own turn as it was", async () => {
    const turn = (model: string, signature?: string) => {
      const call = (n: number, sig?: string) => ({ type: "toolCall" as const, id: `${model}-${n}`, name: "lookup", arguments: { n }, ...(sig === undefined ? {} : { thoughtSignature: sig }) })
      const usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }
      return [
        { role: "assistant" as const, content: [call(0, signature), call(1)], api: "google-generative-ai" as const, provider: "google", model, usage, stopReason: "toolUse" as const, timestamp: 0 },
        ...[0, 1].map((n) => ({ role: "toolResult" as const, toolCallId: `${model}-${n}`, toolName: "lookup", content: [{ type: "text" as const, text: "v" }], isError: false, timestamp: 0 })),
      ]
    }
    const context = normalizeContext({ messages: [user, ...turn("gemma-4-26b-a4b-it"), ...turn("gemini-helium", "c2lnbmVk"), user] })
    const { contents } = await wire({ id: "gemini-helium", thinkingLevel: "low" }, context)
    const signatures = contents.flatMap((c) => c.parts.filter((p) => "functionCall" in p).map((p) => p["thoughtSignature"]))
    expect(signatures).toEqual(["skip_thought_signature_validator", "skip_thought_signature_validator", "c2lnbmVk", undefined])
  })
})
