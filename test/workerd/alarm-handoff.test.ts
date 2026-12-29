import { spawnSync } from "node:child_process"
import { mkdirSync } from "node:fs"
import { join } from "node:path"
import { Miniflare } from "miniflare"
import { afterAll, beforeAll, expect, test } from "vitest"

/**
 * The alarm handoff and the early timer on workerd. The node suite covers their logic; only workerd
 * decides whether a pass outlives the `alarm()` that started it, and whether a later one may await it.
 */
const repoRoot = join(import.meta.dirname, "..", "..")
const outDir = join(repoRoot, "data", "scratch", "workerd-alarm-handoff")
const POLL_DEADLINE_MS = 10_000

let mf: Miniflare | undefined

beforeAll(async () => {
  mkdirSync(outDir, { recursive: true })
  const build = spawnSync(
    "bun",
    [
      "build",
      join(import.meta.dirname, "fixture", "alarm-handoff-worker.ts"),
      "--outdir",
      outDir,
      "--target",
      "browser",
      "--format",
      "esm",
      "--external",
      "cloudflare:workers",
    ],
    { cwd: repoRoot, encoding: "utf8" },
  )
  expect(build.status, build.stderr).toBe(0)
  mf = new Miniflare({
    modules: true,
    scriptPath: join(outDir, "alarm-handoff-worker.js"),
    compatibilityDate: "2026-07-01",
    durableObjects: {
      ORG: { className: "HandoffOrg", useSQLite: true },
      FLOORED: { className: "FlooredOrg", useSQLite: true },
    },
  })
  await mf.ready
}, 30_000)

afterAll(async () => {
  await mf?.dispose()
})

async function call<T>(path: string): Promise<T> {
  const response = await mf!.dispatchFetch(`http://handoff${path}`)
  const body = await response.text()
  expect(response.status, body).toBe(200)
  return JSON.parse(body) as T
}

async function until<T>(path: string, done: (observed: T) => boolean): Promise<T> {
  const deadline = Date.now() + POLL_DEADLINE_MS
  let last = await call<T>(path)
  while (!done(last) && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 50))
    last = await call<T>(path)
  }
  return last
}

type Observed = { readonly events: ReadonlyArray<string>; readonly nextJobAt: number | null }

// admits: boundary-io: the kept pass dies with its alarm invocation, or a second alarm reruns the job; only workerd runs both invocations
test("a pass outlives its alarm, a later alarm joins it, and the job runs once", async () => {
  await call("/seed")
  await until<Observed>("/", (o) => o.events.includes("alarm-out"))
  await call("/write")
  await until<Observed>("/", (o) => o.events.filter((event) => event === "alarm-in").length > 1)
  await call("/release")
  const settled = await until<Observed>("/", (o) => o.events.includes("job-end"))

  expect(settled.events.filter((event) => event.startsWith("job"))).toEqual(["job-start", "job-end"])
  expect(settled.events.slice(0, 4)).toEqual(["alarm-in", "job-start", "alarm-out", "alarm-in"])
  expect((await until<Observed>("/", (o) => o.nextJobAt === null)).nextJobAt).toBeNull()
}, 20_000)

// admits: boundary-io: a timer set by an RPC that has returned never fires, so floored work waits out the floor; workerd timer lifetime
test("the early timer sends floored work while the durable alarm waits at the floor", async () => {
  expect(await call<number>("/floor/seed")).toBeGreaterThan(50_000)
  const settled = await until<{ sent: ReadonlyArray<string>; pending: number }>("/floor", (o) => o.pending === 0)
  expect(settled).toEqual({ sent: ["evt_1"], pending: 0 })
}, 20_000)
