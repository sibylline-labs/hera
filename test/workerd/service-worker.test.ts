import { join } from "node:path"
import { kCurrentWorker, Miniflare } from "miniflare"
import { afterAll, beforeAll, describe, expect, test } from "vitest"
import { bundleWorkerFixtures } from "./bundle"

const repoRoot = join(import.meta.dirname, "..", "..")
const outDir = join(repoRoot, "data", "scratch", "workerd-service")
const org = "01ARZ3NDEKTSV4RRFFQ69G5FAV"
const callerKey = "caller-key"

interface Entrypoint {
  whoami(key: string, binding: string): Promise<unknown>
  forwarded(orgId: unknown): Promise<unknown>
}

interface Kiosk {
  ask(worker: "singleTenant" | "untenanted", input: "org" | "fixed" | "tenantDo"): Promise<unknown>
  orgless(): Promise<unknown>
}

interface Vault {
  ask(key: string, method: string, id: string): Promise<unknown>
  orgless(): Promise<unknown>
}

let mf: Miniflare | undefined
let entrypoint: Entrypoint
let kiosk: Kiosk
let vault: Vault

beforeAll(async () => {
  bundleWorkerFixtures(["service-worker.ts"], outDir)
  mf = new Miniflare({
    modules: true,
    scriptPath: join(outDir, "service-worker.js"),
    compatibilityDate: "2026-07-01",
    bindings: { HERA_LOCAL_WORKERD: "1", CALLER_KEY: callerKey, CALLER_ORG: org },
    durableObjects: { VaultStore: { className: "VaultStore", useSQLite: true }, OrdersTenant: { className: "OrdersTenant", useSQLite: true }, ForeignTenant: { className: "OrdersTenant", useSQLite: true } },
    serviceBindings: {
      ORDERS: { name: kCurrentWorker, entrypoint: "OrdersEntrypoint" },
      KIOSK: { name: kCurrentWorker, entrypoint: "KioskEntrypoint" },
      LEDGER: { name: kCurrentWorker, entrypoint: "LedgerEntrypoint" },
      VAULT: { name: kCurrentWorker, entrypoint: "VaultEntrypoint" },
    },
  })
  const bindings = await mf.getBindings<{ ORDERS: Entrypoint; KIOSK: Kiosk; VAULT: Vault }>()
  entrypoint = bindings.ORDERS
  kiosk = bindings.KIOSK
  vault = bindings.VAULT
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

  // admits: integration: a call through a real service binding with no org reaches its handler, and only where the Worker says it has none
  test("answers a caller with no org from a single-tenant and a tenant-less Worker, and refuses it on a multi-tenant one", async () => {
    for (const worker of ["singleTenant", "untenanted"] as const) {
      expect(await kiosk.ask(worker, "org")).toEqual({ ok: true, value: null })
      expect(await kiosk.ask(worker, "fixed")).toEqual({ ok: true, value: "kiosk" })
      expect(await kiosk.ask(worker, "tenantDo")).toMatchObject({ ok: false, status: 400, code: "invalid_subject" })
    }
    expect(await kiosk.orgless()).toMatchObject({ ok: false, status: 400, code: "invalid_subject" })
  })

  // admits: integration: the held client is called from inside a real Durable Object, and the method name crosses a real service binding
  test("runs a door's method whose Durable Object calls a client the Worker does not have", async () => {
    expect(await vault.ask(callerKey, "total", "a")).toEqual({ ok: true, value: "total:a" })
    expect(await vault.ask(callerKey, "clients", "a")).toEqual({ ok: true, value: [] })
    expect(await vault.ask(callerKey, "toString", "a")).toMatchObject({ ok: false, status: 404, code: "not_found" })
    expect(await vault.orgless()).toMatchObject({ ok: false, status: 400, code: "invalid_subject" })
  })

  // admits: integration: whether workerd takes the wired worker, with its extra members, as a default export
  test("serves the wired worker as the default export", async () => {
    const response = await mf!.dispatchFetch("http://orders/")
    expect([response.status, ((await response.json()) as { code: string }).code]).toEqual([404, "not_found"])
  })
})
