import { spawnSync } from "node:child_process"
import { mkdirSync, rmSync } from "node:fs"
import { join } from "node:path"
import { Miniflare } from "miniflare"
import { afterAll, beforeAll, expect, test } from "vitest"

/** Durable operations on workerd, where the platform fires every alarm. */
const repoRoot = join(import.meta.dirname, "..", "..")
const outDir = join(repoRoot, "data", "scratch", "workerd-operations")
const POLL_DEADLINE_MS = 10_000

const persistDir = join(outDir, "persist")

let mf: Miniflare | undefined

/** Starts the Worker over the same storage: a restart, or with another version a deploy. */
async function start(version: string): Promise<void> {
  await mf?.dispose()
  mf = new Miniflare({
    modules: true,
    scriptPath: join(outDir, "operations-worker.js"),
    compatibilityDate: "2026-07-01",
    bindings: { DEPLOY_VERSION: version },
    durableObjects: { ORG: { className: "OpsOrg", useSQLite: true } },
    durableObjectsPersist: persistDir,
  })
  await mf.ready
}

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
  rmSync(persistDir, { recursive: true, force: true })
  await start("v1")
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

async function until(op: string, status: string): Promise<Observed["result"]> {
  const deadline = Date.now() + POLL_DEADLINE_MS
  let last = await call(`/result?op=${op}`)
  while (last.result.status !== status && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 50))
    last = await call(`/result?op=${op}`)
  }
  expect(last.result.status).toBe(status)
  return last.result
}

// admits: boundary-io: chunk blobs do not survive the real SQLite, or the platform alarm never fires for an expiry
test("a split payload reaches its handler, and the completed row deletes itself", async () => {
  await call("/submit?op=measure")
  expect(await until("measure", "completed")).toMatchObject({ result: 500_000 })
  await until("measure", "not_found")
}, 25_000)

// admits: boundary-io: a renewal on wake is lost, unarmed or repeated across real restarts over stored state
test("a restart leaves a spent operation failed, and a new deploy version runs it again", async () => {
  await call("/submit?op=fixedInV2")
  await until("fixedInV2", "failed")
  await start("v1")
  await new Promise((resolve) => setTimeout(resolve, 300))
  expect((await call("/result?op=fixedInV2")).result.status).toBe("failed")
  await start("v2")
  expect(await until("fixedInV2", "completed")).toMatchObject({ result: expect.stringMatching(/^500000 in generation \d+$/) })
}, 40_000)
