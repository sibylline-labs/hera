import { mkdirSync } from "node:fs"
import { builtinModules } from "node:module"
import { join } from "node:path"
import { build } from "esbuild"
import { Miniflare } from "miniflare"
import { afterAll, beforeAll, expect, test } from "vitest"

/**
 * The entries `Hera.worker` does not reach, on workerd. A tail consumer reads what the runtime
 * itself records of each invocation, the exception text it would export included.
 */
const repoRoot = join(import.meta.dirname, "..", "..")
const outDir = join(repoRoot, "data", "scratch", "workerd-entry-guard")
const SECRET = ["ghp", "aB3dE5fG7hJ9kL1mN2pQ4rS6tU8vW0xYz123"].join("_")
const FIXED = "Hera boundary caught a defect; details are in the scrubbed log record"
const TAIL = `export default { async tail(events, env) {
  const seen = events.map((e) => ({ exceptions: e.exceptions.map((x) => x.name + ": " + x.message), logs: e.logs.map((l) => l.message) }))
  await env.SEEN.fetch("http://seen/", { method: "POST", body: JSON.stringify(seen) })
} }`

interface Seen {
  readonly exceptions: ReadonlyArray<string>
  readonly logs: ReadonlyArray<unknown>
}

const tailed: Array<Seen> = []
let mf: Miniflare | undefined

beforeAll(async () => {
  mkdirSync(outDir, { recursive: true })
  // The settings of `agent-host.test.ts`: the fixture hosts an agent.
  await build({
    entryPoints: [join(import.meta.dirname, "fixture", "entry-guard-worker.ts")],
    outfile: join(outDir, "entry-guard-worker.js"),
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
    workers: [
      {
        name: "guarded",
        modules: [{ type: "ESModule", path: join(outDir, "entry-guard-worker.js") }],
        compatibilityDate: "2026-07-01",
        compatibilityFlags: ["nodejs_compat"],
        durableObjects: {
          ORG: { className: "ThrowingOrg", useSQLite: true },
          AGENT: { className: "ThrowingAgent", useSQLite: true },
          BLOCKED: { className: "BlockedOrg", useSQLite: true },
          WAKING: { className: "WakingOrg", useSQLite: true },
        },
        serviceBindings: { RAW: { name: "guarded", entrypoint: "RawEntrypoint" } },
        tails: ["tail"],
      },
      {
        name: "tail",
        modules: true,
        script: TAIL,
        compatibilityDate: "2026-07-01",
        serviceBindings: {
          SEEN: async (request) => {
            tailed.push(...((await request.json()) as ReadonlyArray<Seen>))
            return new Response(null, { status: 204 })
          },
        },
      },
    ],
  })
  await mf.ready
}, 30_000)

afterAll(async () => {
  await mf?.dispose()
})

/** The runtime's records of the invocations that logged a defect of class `name`, once there are `count`. */
async function defects(name: string, count = 1): Promise<ReadonlyArray<Seen>> {
  const deadline = Date.now() + 15_000
  for (;;) {
    const found = tailed.filter((seen) => JSON.stringify(seen.logs).includes(name))
    if (found.length >= count || Date.now() > deadline) return found
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
}

async function openSocket() {
  const { webSocket: ws } = await mf!.dispatchFetch("http://guarded/ws", { headers: { upgrade: "websocket" } })
  if (ws === null) throw new Error("the upgrade was refused")
  const closed = new Promise<readonly [number, string]>((resolve) => {
    ws.addEventListener("close", ({ code, reason }) => resolve([code, reason]))
  })
  ws.accept()
  return { ws, closed }
}

// admits: boundary-io: a Durable Object's raw text in its answer; only the runtime dispatches `fetch`
test("a throwing fetch answers 503 problem+json under the request id it logged", async () => {
  const response = await mf!.dispatchFetch("http://guarded/x")
  const body = (await response.json()) as { readonly code: string; readonly request_id: string }
  expect([response.status, response.headers.get("content-type")]).toEqual([503, expect.stringContaining("application/problem+json")])
  expect(body.code).toBe("internal_unavailable")
  const [seen] = await defects("TypeError")
  expect(seen?.exceptions).toEqual([])
  expect(JSON.stringify(seen?.logs)).toContain("do.fetch")
  expect(JSON.stringify(seen?.logs)).toContain(body.request_id)
})

// admits: boundary-io: a client left on a socket whose handler failed; workerd dispatches and closes
test("a throwing webSocketMessage closes the socket 1011 with a fixed reason", async () => {
  const { ws, closed } = await openSocket()
  ws.send("x")
  expect(await closed).toEqual([1011, "internal error"])
  expect((await defects("RangeError"))[0]?.exceptions).toEqual([])
}, 20_000)

// admits: boundary-io: the raw text of a failed close in the runtime's exception record
test("a throwing webSocketClose leaves no exception", async () => {
  const { ws } = await openSocket()
  ws.close(4001, "bye")
  const seen = await defects("ReferenceError")
  expect(seen.length).toBeGreaterThan(0)
  expect(seen.flatMap((s) => s.exceptions)).toEqual([])
}, 20_000)

// admits: boundary-io: a sanitized alarm the platform no longer retries, or a raw one it records
test("a throwing alarm rejects with fixed text and is retried, on an agent host too", async () => {
  await mf!.dispatchFetch("http://guarded/alarm")
  await mf!.dispatchFetch("http://guarded/agent-alarm")
  const [org, agent] = await Promise.all([defects("SyntaxError", 2), defects("EvalError")])
  expect(org.length).toBeGreaterThanOrEqual(2)
  expect(agent.length).toBeGreaterThanOrEqual(1)
  for (const { exceptions } of [...org, ...agent]) expect(exceptions).toEqual([expect.stringContaining(FIXED)])
}, 20_000)

// admits: boundary-io: a raw entrypoint method's message crossing Workers RPC to its caller
test("a raw entrypoint method under entry rejects with fixed text", async () => {
  const { rejected } = (await (await mf!.dispatchFetch("http://guarded/method")).json()) as { readonly rejected: string }
  expect(rejected).toContain(FIXED)
  expect(JSON.stringify((await defects("URIError"))[0]?.logs)).toContain("rpc.apply")
})

// admits: boundary-io: only the runtime writes the exception record of a rejected `ctx.waitUntil`
test("a rejected ctx.waitUntil leaves one scrubbed line and no exception", async () => {
  await mf!.dispatchFetch("http://guarded/wait-until")
  const [seen] = await defects("AggregateError")
  expect(seen?.exceptions).toEqual([])
  expect(seen?.logs).toHaveLength(1)
  expect(JSON.stringify(seen?.logs)).toContain("hera.worker.wait_until_rejected")
})

// admits: boundary-io: only the runtime resets the object, records the exception and picks the error its caller reads
test("a rejected ctx.blockConcurrencyWhile sends fixed text to the runtime and the caller", async () => {
  const [rejection, next] = (await (await mf!.dispatchFetch("http://guarded/blocked")).json()) as ReadonlyArray<unknown>
  const constructed = await (await mf!.dispatchFetch("http://guarded/blocked-constructor")).text()
  expect(JSON.stringify(rejection)).toContain(FIXED)
  expect(constructed).toContain(FIXED)
  expect(JSON.stringify([rejection, constructed])).not.toContain(SECRET)
  // The reset object is built again, and a callback's value comes back.
  expect(next).toEqual({ value: "blocked value" })
  for (const name of ["BlockedCallError", "BlockedConstructorError"]) {
    const [seen] = await defects(name)
    expect(seen?.exceptions).toEqual([expect.stringContaining(FIXED)])
    expect(seen?.logs).toHaveLength(1)
    expect(JSON.stringify(seen?.logs)).toContain("do.blockConcurrencyWhile")
  }
}, 20_000)

// admits: boundary-io: only workerd copies the own properties of a constructor's error to the stub's caller
test("a migration that fails on wake keeps SQLite's text in the object", async () => {
  const rejections = await (await mf!.dispatchFetch("http://guarded/wake")).json()
  const failed = {
    rejected: "HeraMigrationError: Durable Object SQLite migration failed",
    own: expect.objectContaining({ migrationName: "001_seed" }),
  }
  expect(rejections).toEqual([failed, failed])
  expect(JSON.stringify(rejections)).not.toContain("private_wake_table")
  const seen = await defects("HeraMigrationError", 2)
  expect(seen.map((s) => [s.exceptions.length, s.logs.length])).toEqual([[0, 1], [0, 1]])
  expect(JSON.stringify(seen)).toContain("do.migrations")
  expect(JSON.stringify(seen)).not.toContain("private_wake_table")
}, 20_000)

// admits: boundary-io: any raw text the cases above did not look for, in every record of the run
test("no record of the run holds the raw text", () => {
  expect(tailed.length).toBeGreaterThan(0)
  expect(JSON.stringify(tailed)).not.toContain(SECRET)
})
