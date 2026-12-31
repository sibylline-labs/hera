import { mkdirSync } from "node:fs"
import { builtinModules } from "node:module"
import { join } from "node:path"
import { build } from "esbuild"
import { Miniflare } from "miniflare"
import { afterAll, beforeAll, describe, expect, test } from "vitest"

/**
 * A dialled `Hera.agent` on workerd: the test process plays Logfire, so a published value reaches the
 * run the way it does in production. Only workerd runs Pi's scheduler across an eviction.
 */
const repoRoot = join(import.meta.dirname, "..", "..")
const outDir = join(repoRoot, "data", "scratch", "workerd-agent-dial")
const DEADLINE_MS = 20_000

type Observed = {
  readonly incarnation: string
  readonly pending: ReadonlyArray<string>
  readonly sent: ReadonlyArray<string>
  readonly meter: ReadonlyArray<string>
}
type Receipt = { readonly accepted: boolean; readonly model?: { readonly id: string; readonly thinkingLevel?: string } }

const MODEL = "/v1/variables/agents_fixture_dial_model/"
const TIERS = "/v1/variables/agents_model_tiers/"

/** The agent's own variable and the tier table; `undefined` is a variable nobody has set. */
let published: unknown
let tiers: unknown
const readNames = new Set<string>()
let mf: Miniflare | undefined
/** Model requests the test holds open, keyed `<model>:<turn>`; any other request passes at once. */
const held = new Map<string, Promise<void>>()

/** Holds one model request until the returned function releases it. */
function hold(request: string): () => void {
  let release = (): void => undefined
  held.set(request, new Promise((resolve) => void (release = resolve)))
  return release
}

beforeAll(async () => {
  mkdirSync(outDir, { recursive: true })
  // The same esbuild settings as the per-org agent suite (the workerd bundle shape `cf` builds).
  await build({
    entryPoints: [join(import.meta.dirname, "fixture", "agent-dial-worker.ts")],
    outfile: join(outDir, "agent-dial-worker.js"),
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
    modules: [{ type: "ESModule", path: join(outDir, "agent-dial-worker.js") }],
    compatibilityDate: "2026-07-01",
    compatibilityFlags: ["nodejs_compat"],
    durableObjects: { DIAL: { className: "DialAgent", useSQLite: true } },
    outboundService: async (request) => {
      const url = new URL(request.url)
      if (url.host === "gate.test") {
        await held.get(url.searchParams.get("request") ?? "")
        return new Response()
      }
      if (url.host !== "logfire.test") return new Response("unexpected egress", { status: 599 })
      readNames.add(url.pathname)
      const value = url.pathname === TIERS ? tiers : published
      if (value === undefined) return new Response("{}", { status: 404 })
      return Response.json({ latest_version: { version: 1, serialized_value: JSON.stringify(value) } })
    },
  })
  await mf.ready
}, 60_000)

afterAll(async () => {
  await mf?.dispose()
})

async function call<T>(name: string, op: string, operation = ""): Promise<T> {
  const response = await mf!.dispatchFetch(`http://agent/?name=${encodeURIComponent(name)}&op=${op}&operation=${operation}`)
  const body = await response.text()
  expect(response.status, body).toBe(200)
  return JSON.parse(body) as T
}

async function until(name: string, done: (o: Observed) => boolean): Promise<Observed> {
  const deadline = Date.now() + DEADLINE_MS
  let last = await call<Observed>(name, "observe")
  while (!done(last) && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 50))
    last = await call<Observed>(name, "observe")
  }
  return last
}

const settledAfter = (requests: number) => (o: Observed) => o.pending.length === 0 && o.meter.length >= requests

describe("the model dial on workerd", () => {
  // admits: integration: a dial that needs a rebuild, registers no unknown id, or lets a banned value through shows only in what a live host sends.
  test("each new run follows the tier table and the agent's variable, and a missing or banned value runs the code default", async () => {
    const name = "org:01ARZ3NDEKTSV4RRFFQ69G5FD1"
    const table = { flash: "gemini-future-tier" }
    const runs: ReadonlyArray<readonly [value: unknown, table: unknown, request: string]> = [
      [undefined, undefined, "gemini-helium@medium"],
      [undefined, table, "gemini-future-tier@medium"],
      [{ tier: "general", effort: "high" }, table, "gemini-4-neon@high"],
      [{ id: "gemini-future-test", thinking: "high" }, table, "gemini-future-test@high"],
      ["gemini-4-argon", table, "gemini-future-tier@medium"],
      ["gemini-2.5-flash", { flash: "gemini-4-argon" }, "gemini-helium@medium"],
    ]
    const incarnations = new Set<string>()
    for (const [i, [value, table, request]] of runs.entries()) {
      published = value
      tiers = table
      const receipt = await call<Receipt>(name, "start", `op-${i}`)
      expect(`${receipt.model?.id}@${receipt.model?.thinkingLevel}`).toBe(request)
      const settled = await until(name, settledAfter(2 * (i + 1)))
      incarnations.add(settled.incarnation)
      expect(settled.sent.slice(2 * i)).toEqual([request, request])
      expect(settled.meter.slice(2 * i)).toEqual(Array(2).fill(`op-${i}:${request.split("@")[0]}`))
    }
    expect(incarnations.size).toBe(1)
    expect([...readNames].sort()).toEqual([MODEL, TIERS])
  }, 60_000)

  // admits: integration: Pi reads the session's model at every generation, so a flip would move a run in flight, and an eviction would forget an unknown id.
  test("a run keeps the model it was accepted with through a flip, a queued run and an eviction", async () => {
    const name = "org:01ARZ3NDEKTSV4RRFFQ69G5FD2"
    tiers = undefined
    published = { id: "gemini-future-a", thinking: "low" }
    const releaseCall = hold("gemini-future-a:0")
    const releaseReply = hold("gemini-future-a:1")
    await call<Receipt>(name, "start", "op-a")
    await until(name, (o) => o.sent.length === 1)

    published = { id: "gemini-future-b", thinking: "high" }
    expect((await call<Receipt>(name, "start", "op-b")).model).toMatchObject({ id: "gemini-future-b", thinkingLevel: "high" })
    expect(await call<Receipt>(name, "start", "op-a")).toMatchObject({ accepted: false, model: { id: "gemini-future-a" } })
    // a's second request is issued after the flip and stays open, so neither run can finish before the eviction.
    releaseCall()
    const before = await until(name, (o) => o.sent.length === 2)
    expect(before.pending).toEqual(["op-a", "op-b"])
    await call(name, "evict")
    releaseReply()

    const settled = await until(name, (o) => o.pending.length === 0)
    expect(settled.incarnation).not.toBe(before.incarnation)
    expect(new Set(settled.meter)).toEqual(new Set(["op-a:gemini-future-a", "op-b:gemini-future-b"]))
    // Every request of a came before every request of b, each at its own level; a replay may repeat one.
    expect([...new Set(settled.sent)]).toEqual(["gemini-future-a@low", "gemini-future-b@high"])
    expect(settled.sent.lastIndexOf("gemini-future-a@low")).toBeLessThan(settled.sent.indexOf("gemini-future-b@high"))
    expect(settled.sent.filter((r) => r === "gemini-future-a@low").length).toBeGreaterThanOrEqual(3)
  }, 60_000)
})
