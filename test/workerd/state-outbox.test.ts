import { spawnSync } from "node:child_process"
import { mkdirSync } from "node:fs"
import { join } from "node:path"
import { Miniflare } from "miniflare"
import { afterAll, beforeAll, expect, test } from "vitest"

/** The state outbox on workerd, where a request really runs while the alarm awaits its sink. */
const repoRoot = join(import.meta.dirname, "..", "..")
const outDir = join(repoRoot, "data", "scratch", "workerd-state-outbox")
const POLL_DEADLINE_MS = 10_000

let mf: Miniflare | undefined

beforeAll(async () => {
  mkdirSync(outDir, { recursive: true })
  const build = spawnSync(
    "bun",
    [
      "build",
      join(import.meta.dirname, "fixture", "state-outbox-worker.ts"),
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
    scriptPath: join(outDir, "state-outbox-worker.js"),
    compatibilityDate: "2026-07-01",
    durableObjects: { ORG: { className: "StateOrg", useSQLite: true } },
  })
  await mf.ready
}, 30_000)

afterAll(async () => {
  await mf?.dispose()
})

type Observed = { readonly sent: ReadonlyArray<readonly [number, unknown]>; readonly pending: ReadonlyArray<number> }

async function call(path: string): Promise<Observed> {
  const response = await mf!.dispatchFetch(`http://state${path}`)
  const body = await response.text()
  expect(response.status, body).toBe(200)
  return JSON.parse(body) as Observed
}

async function until(done: (observed: Observed) => boolean): Promise<Observed> {
  const deadline = Date.now() + POLL_DEADLINE_MS
  let last = await call("/")
  while (!done(last) && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 50))
    last = await call("/")
  }
  return last
}

// admits: boundary-io: the older acknowledgement deletes a state staged while the alarm awaited, or no alarm comes for it; only workerd fires the alarms
test("a state staged while the alarm delivers the older one is kept and delivered by the next alarm", async () => {
  await call("/stage?state=running")
  await until((o) => o.sent.length === 1)
  expect((await call("/stage?state=settled")).pending).toEqual([2])
  await call("/release")
  const settled = await until((o) => o.pending.length === 0)
  expect(settled).toEqual({ sent: [[1, "running"], [2, "settled"]], pending: [] })
}, 20_000)
