import { spawnSync } from "node:child_process"
import { mkdirSync } from "node:fs"
import { join } from "node:path"
import { Miniflare } from "miniflare"
import { afterAll, beforeAll, expect, test } from "vitest"

/** Durable operations on workerd, where the platform fires every alarm. */
const repoRoot = join(import.meta.dirname, "..", "..")
const outDir = join(repoRoot, "data", "scratch", "workerd-operations")
const POLL_DEADLINE_MS = 10_000

let mf: Miniflare | undefined

beforeAll(async () => {
  mkdirSync(outDir, { recursive: true })
  const build = spawnSync(
    "bun",
    [
      "build",
      join(import.meta.dirname, "fixture", "operations-worker.ts"),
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
    scriptPath: join(outDir, "operations-worker.js"),
    compatibilityDate: "2026-07-01",
    durableObjects: { ORG: { className: "OpsOrg", useSQLite: true } },
  })
  await mf.ready
}, 30_000)

afterAll(async () => {
  await mf?.dispose()
})

type Observed = { readonly calls: ReadonlyArray<string>; readonly result: { readonly status: string } }

async function call(path: string): Promise<Observed> {
  const response = await mf!.dispatchFetch(`http://ops${path}`)
  const body = await response.text()
  expect(response.status, body).toBe(200)
  return JSON.parse(body) as Observed
}

// admits: boundary-io: the DDL, the fenced writes or the retry's arm fail on the real SQLite and alarm; only workerd runs both
test("the alarm times an attempt out, retries it past its finished step and stores the result", async () => {
  await call("/provision")
  const deadline = Date.now() + POLL_DEADLINE_MS
  let last = await call("/")
  while (last.result.status === "pending" && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 50))
    last = await call("/")
  }
  expect(last).toEqual({
    calls: ["create", "notify 1", "notify 2"],
    result: { status: "completed", result: { ticket: "ticket-red", attempt: 2 } },
  })
  // The same id again changes nothing: no step runs a second time.
  expect(await call("/provision")).toEqual(last)
}, 20_000)
