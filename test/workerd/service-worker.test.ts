import { spawnSync } from "node:child_process"
import { mkdirSync } from "node:fs"
import { join } from "node:path"
import { kCurrentWorker, Miniflare } from "miniflare"
import { afterAll, beforeAll, describe, expect, test } from "vitest"

const repoRoot = join(import.meta.dirname, "..", "..")
const outDir = join(repoRoot, "data", "scratch", "workerd-service")
const org = "01ARZ3NDEKTSV4RRFFQ69G5FAV"
const callerKey = "caller-key"

interface Entrypoint {
  whoami(key: string, binding: string): Promise<unknown>
  forwarded(orgId: unknown): Promise<unknown>
}

let mf: Miniflare | undefined
let entrypoint: Entrypoint

beforeAll(async () => {
  mkdirSync(outDir, { recursive: true })
  const build = spawnSync(
    "bun",
    ["build", join(import.meta.dirname, "fixture", "service-worker.ts"), "--outdir", outDir, "--target", "browser", "--format", "esm", "--external", "cloudflare:workers"],
    { cwd: repoRoot, encoding: "utf8" },
  )
  expect(build.status, build.stderr).toBe(0)
  mf = new Miniflare({
    modules: true,
    scriptPath: join(outDir, "service-worker.js"),
    compatibilityDate: "2026-07-01",
    bindings: { HERA_LOCAL_WORKERD: "1", CALLER_KEY: callerKey, CALLER_ORG: org },
    durableObjects: { OrdersTenant: { className: "OrdersTenant", useSQLite: true }, ForeignTenant: { className: "OrdersTenant", useSQLite: true } },
    serviceBindings: { ORDERS: { name: kCurrentWorker, entrypoint: "OrdersEntrypoint" } },
  })
  entrypoint = (await mf.getBindings<{ ORDERS: Entrypoint }>()).ORDERS
}, 30_000)

afterAll(async () => {
  await mf?.dispose()
})

describe("createWorker on workerd", () => {
  // admits: integration: a real stub is an RPC proxy that answers every property; only workerd shows it survives as an Effect's value
  test("reaches the org's object through a service binding, and refuses an unowned one, a caller with no credential and an org the caller names", async () => {
    expect(await entrypoint.whoami(callerKey, "OrdersTenant")).toEqual({ ok: true, value: `org:${org}` })
    expect(await entrypoint.whoami(callerKey, "ForeignTenant")).toMatchObject({ ok: false, status: 403, code: "forbidden" })
    expect(await entrypoint.whoami(org, "OrdersTenant")).toMatchObject({ ok: false, status: 401, code: "unauthorized" })
    expect(await entrypoint.forwarded(org)).toMatchObject({ ok: false, status: 400, code: "invalid_subject" })
    expect(await entrypoint.forwarded({ orgId: org })).toMatchObject({ ok: false, status: 400, code: "invalid_subject" })
  })

  // admits: integration: whether workerd takes the wired worker, with its extra members, as a default export
  test("serves the wired worker as the default export", async () => {
    const response = await mf!.dispatchFetch("http://orders/")
    expect([response.status, ((await response.json()) as { code: string }).code]).toEqual([404, "not_found"])
  })
})
