import { mkdirSync } from "node:fs"
import { builtinModules } from "node:module"
import { join } from "node:path"
import { build } from "esbuild"
import { Miniflare } from "miniflare"
import { afterAll, beforeAll, describe, expect, test } from "vitest"

/**
 * `recover`, prompt chunks and tool plans across real evictions, and the production model adapter.
 * Only workerd drops an object mid-call, resumes it from its alarm and applies its own rules to `fetch`.
 */
const repoRoot = join(import.meta.dirname, "..", "..")
const outDir = join(repoRoot, "data", "scratch", "workerd-agent-capability")
const DEADLINE_MS = 15_000

type Result = { readonly id: string; readonly isError: boolean; readonly text: string }
type Observed = {
  readonly pending: number
  readonly ran: ReadonlyArray<{ readonly tool: string; readonly phase: string; readonly callId: string; readonly operationId: string | null }>
  readonly results: ReadonlyArray<Result>
  readonly prompts: ReadonlyArray<ReadonlyArray<Readonly<Record<string, string | null>>>>
  readonly waiting: ReadonlyArray<{ readonly session: string; readonly callId: string; readonly tool: string; readonly reason: string; readonly operationId?: string }>
}
const requests: Array<{ readonly url: string; readonly key: string | null }> = []
let mf: Miniflare | undefined

beforeAll(async () => {
  mkdirSync(outDir, { recursive: true })
  await build({
    entryPoints: [join(import.meta.dirname, "fixture", "agent-capability-worker.ts")],
    outfile: join(outDir, "worker.js"),
    bundle: true,
    format: "esm",
    platform: "neutral",
    target: "es2022",
    conditions: ["workerd", "worker", "browser"],
    mainFields: ["module", "main"],
    external: ["cloudflare:workers", "node:*", ...builtinModules],
    logLevel: "error",
  })
  mf = new Miniflare({
    modules: [{ type: "ESModule", path: join(outDir, "worker.js") }],
    compatibilityDate: "2026-07-01",
    compatibilityFlags: ["nodejs_compat"],
    durableObjects: {
      CAPABLE: { className: "CapableAgent", useSQLite: true },
      PLAIN: { className: "PlainAgent", useSQLite: true },
    },
    outboundService: (request) => {
      requests.push({ url: request.url, key: request.headers.get("x-goog-api-key") })
      const chunk = {
        responseId: "resp-1",
        modelVersion: "gemini-helium-001",
        candidates: [{ content: { role: "model", parts: [{ text: "hey" }] }, finishReason: "STOP" }],
        usageMetadata: { promptTokenCount: 3, candidatesTokenCount: 1, totalTokenCount: 4 },
      }
      return new Response(`data: ${JSON.stringify(chunk)}\r\n\r\n`, { headers: { "content-type": "text/event-stream", "cf-aig-log-id": "log-1" } })
    },
  })
  await mf.ready
}, 60_000)

afterAll(async () => {
  await mf?.dispose()
})

const object = (suffix: string) => {
  const name = `org:01ARZ3NDEKTSV4RRFFQ69G5${suffix}`
  const call = async <T>(op: string, args: Readonly<Record<string, string>> = {}): Promise<T> => {
    const response = await mf!.dispatchFetch(`http://agent/?${new URLSearchParams({ name, op, ...args })}`)
    const body = await response.text()
    expect(response.status, body).toBe(200)
    return JSON.parse(body) as T
  }
  const until = async (done: (o: Observed) => boolean): Promise<Observed> => {
    const deadline = Date.now() + DEADLINE_MS
    let last = await call<Observed>("observe")
    while (!done(last) && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 50))
      last = await call<Observed>("observe")
    }
    expect(done(last), JSON.stringify(last)).toBe(true)
    return last
  }
  const start = (script: string, operation: string) => call("start", { script, operation })
  return { call, until, start, evict: () => call("evict") }
}
const settled = (o: Observed) => o.pending === 0
const phases = (o: Observed, tool: string) => o.ran.filter((r) => r.tool === tool).map((r) => r.phase)

describe.concurrent("agent capabilities on workerd", () => {
  // admits: boundary-io: an evicted payment running twice, or ending as an error nobody reconciled; only a real eviction leaves Pi's intent without a result.
  test("an evicted call of a recover tool runs recover, again after a second eviction, and never execute twice", async () => {
    const agent = object("FC1")
    await agent.start("pay", "op-pay")
    await agent.until((o) => phases(o, "pay").includes("execute"))
    await agent.evict()
    await agent.until((o) => phases(o, "pay").includes("recover"))
    await agent.evict()
    const done = await agent.until(settled)
    expect(phases(done, "pay").filter((p) => p === "execute")).toHaveLength(1)
    expect(phases(done, "pay").filter((p) => p === "recover")).toHaveLength(2)
    expect(done.ran.filter((r) => r.tool === "pay").every((r) => r.callId === "call_0_0" && r.operationId === "op-pay")).toBe(true)
    expect(done.results).toEqual([{ id: "call_0_0", isError: false, text: "payment for o-1 had landed" }])
  }, 40_000)

  // admits: boundary-io: a chunk evaluated again after an eviction changing the prompt under a run, or a cleared slot still reaching the model.
  test("a chunk keeps its text through an eviction, is asked again by the next operation, and null removes it", async () => {
    const agent = object("FC2")
    await agent.start("chunks", "op-one")
    await agent.until((o) => o.prompts.length === 2) // the second request is in flight
    await agent.evict()
    const first = await agent.until(settled)
    expect(first.prompts.length).toBeGreaterThanOrEqual(3)
    const prompt = { preamble: "You are a terse test agent.", policy: "<policy>\nRefund nobody.\n</policy>", stamp: "<stamp>\nrender 1\n</stamp>" }
    for (const sent of first.prompts) expect(sent).toEqual([prompt])

    await agent.start("chunks", "op-silent")
    const second = await agent.until((o) => settled(o) && o.prompts.length > first.prompts.length)
    expect(second.prompts.at(-1)).toEqual([prompt, { stamp: null }])
    expect(phases(second, "stamp")).toHaveLength(2) // one per operation
  }, 40_000)

  // admits: boundary-io: a budget raised between two calls admitting the one it had refused, across an eviction that makes Pi read everything back.
  test("raising the budget admits the next call and leaves the refused one refused", async () => {
    const agent = object("FC3")
    await agent.call("set", { key: "limit", value: "1" })
    await agent.start("budget", "op-budget")
    await agent.until((o) => o.results.length === 2)
    await agent.call("set", { key: "limit", value: "5" })
    await agent.evict()
    const done = await agent.until(settled)
    expect(done.results).toEqual([
      { id: "call_0_0", isError: false, text: "lookup ok" },
      { id: "call_1_0", isError: true, text: expect.stringContaining("the run's budget is spent") },
      { id: "call_2_0", isError: false, text: "lookup ok" },
    ])
    expect(done.ran.filter((r) => r.tool === "lookup").map((r) => r.callId)).toEqual(["call_0_0", "call_2_0"])
  }, 40_000)

  // admits: boundary-io: a held call lost or run by an eviction, or a decision from another request not waking the run.
  test("a waiting call survives an eviction and runs once decided", async () => {
    const agent = object("FC4")
    await agent.start("refund", "op-refund")
    const held = await agent.until((o) => o.waiting.length === 1)
    expect(held.waiting).toMatchObject([{ session: "1", operationId: "op-refund", callId: "call_0_0", tool: "refund", reason: "a refund needs a person" }])
    await agent.evict()
    const after = await agent.until((o) => o.waiting.length === 1)
    expect(after.results).toEqual([])
    const decide = { session: "1", callId: "call_0_0", allowed: "true" }
    expect(await agent.call("decide", decide)).toEqual({ accepted: true })
    const done = await agent.until(settled)
    expect(await agent.call("decide", decide)).toEqual({ accepted: false })
    expect(done.results).toEqual([{ id: "call_0_0", isError: false, text: "refund ok" }])
    expect(phases(done, "refund")).toEqual(["execute"])
  }, 40_000)

  // admits: boundary-io: a refused call running, or a cancelled one left waiting for a decision nobody can use.
  test("a refused call tells the model why, and a cancelled run stops waiting", async () => {
    const refused = object("FC5")
    await refused.start("refund", "op-refused")
    await refused.until((o) => o.waiting.length === 1)
    await refused.call("decide", { session: "1", callId: "call_0_0", allowed: "false" })
    const done = await refused.until(settled)
    expect(done.results).toEqual([{ id: "call_0_0", isError: true, text: expect.stringContaining("over the limit") }])
    expect(phases(done, "refund")).toEqual([])

    const cancelled = object("FC6")
    await cancelled.start("refund", "op-cancelled")
    await cancelled.until((o) => o.waiting.length === 1)
    expect(await cancelled.call("cancel", { operation: "op-cancelled" })).toEqual({ cancelled: true })
    expect((await cancelled.until(settled)).waiting).toEqual([])
  }, 40_000)

  // admits: boundary-io: a deploy that drops the plan running a held refund nobody approved, or one that drops the tool leaving the call listed for ever.
  test("a held call stays held when a deploy drops the plans, and ends when it drops the tool", async () => {
    const unplanned = object("FC8")
    await unplanned.start("refund", "op-unplanned")
    await unplanned.until((o) => o.waiting.length === 1)
    await unplanned.call("set", { key: "dropPlans", value: "1" })
    await unplanned.evict()
    await new Promise((resolve) => setTimeout(resolve, 1_000))
    const held = await unplanned.call<Observed>("observe")
    expect([held.waiting.length, phases(held, "refund")]).toEqual([1, []])
    await unplanned.call("decide", { session: "1", callId: "call_0_0", allowed: "false" })
    expect((await unplanned.until(settled)).results).toEqual([{ id: "call_0_0", isError: true, text: expect.stringContaining("over the limit") }])

    const toolless = object("FC9")
    await toolless.start("refund", "op-toolless")
    await toolless.until((o) => o.waiting.length === 1)
    await toolless.call("set", { key: "dropTool", value: "refund" })
    await toolless.evict()
    const done = await toolless.until(settled)
    expect(done.waiting).toEqual([])
    expect(done.results).toEqual([{ id: "call_0_0", isError: true, text: expect.stringContaining("not available") }])
  }, 40_000)

  // admits: boundary-io: pi-ai handing `fetch` to the Google SDK in a way workerd refuses; every other workerd suite replaces the upstream.
  test("the production adapter reaches the gateway, and its response metadata is metered", async () => {
    const answer = await object("FC7").call<{ status: string; answer: string; meter: ReadonlyArray<Record<string, unknown>> }>("ask")
    expect(answer).toMatchObject({ status: "done", answer: "hey" })
    expect(answer.meter).toHaveLength(1)
    expect(answer.meter[0]).toMatchObject({
      logId: "log-1",
      operationId: "op-real",
      model: "gemini-helium",
      responseModel: "gemini-helium-001",
      responseId: "resp-1",
      finishReason: "STOP",
    })
    expect(answer.meter[0]?.respondedAtMs).toBeLessThanOrEqual(Number(answer.meter[0]?.atMs))
    expect(requests).toEqual([
      { url: "https://gateway.ai.cloudflare.com/v1/acct_fixture/gw-fixture/google-ai-studio/v1beta/models/gemini-helium:streamGenerateContent?alt=sse", key: "fixture-key" },
    ])
  }, 40_000)
})
