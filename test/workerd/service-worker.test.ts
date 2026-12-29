import { spawnSync } from "node:child_process"
import { mkdirSync } from "node:fs"
import { join } from "node:path"
import { kCurrentWorker, Miniflare } from "miniflare"
import { afterAll, beforeAll, describe, expect, test } from "vitest"

const repoRoot = join(import.meta.dirname, "..", "..")
const outDir = join(repoRoot, "data", "scratch", "workerd-service")
const org = "01ARZ3NDEKTSV4RRFFQ69G5FAV"

interface Entrypoint {
  whoami(orgId: string, binding: string): Promise<unknown>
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
    bindings: { HERA_LOCAL_WORKERD: "1" },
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
  test("reaches the org's object through a service binding, and refuses an unowned one or a malformed org", async () => {
    expect(await entrypoint.whoami(org, "OrdersTenant")).toEqual({ ok: true, value: `org:${org}` })
    expect(await entrypoint.whoami(org, "ForeignTenant")).toMatchObject({ ok: false, status: 403, code: "forbidden" })
    expect(await entrypoint.whoami("acme", "OrdersTenant")).toMatchObject({ ok: false, status: 400, code: "invalid_subject" })
  })

  // admits: integration: whether workerd takes the wired worker, with its extra members, as a default export
  test("serves the wired worker as the default export", async () => {
    const response = await mf!.dispatchFetch("http://orders/")
    expect([response.status, ((await response.json()) as { code: string }).code]).toEqual([404, "not_found"])
  })
})
