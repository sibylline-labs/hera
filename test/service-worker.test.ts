import * as Effect from "effect/Effect"
import { describe, expect, it } from "vitest"
import { createWorker, Hera, type HeraServiceSpec, type OrgId } from "../src/index.js"
import { SAMPLE_IDS } from "../src/testing/index.js"

const org = SAMPLE_IDS.orgId

/** A namespace that answers each lookup with the jurisdictions and name it was asked for. */
function recordingNamespace(jurisdictions: ReadonlyArray<string> = []): DurableObjectNamespace {
  return {
    jurisdiction: (jurisdiction: string) => recordingNamespace([...jurisdictions, jurisdiction]),
    idFromName: (name: string) => name,
    get: (name: string) => ({ jurisdictions, name }),
  } as unknown as DurableObjectNamespace
}

interface TestEnv {
  readonly OrdersTenant: DurableObjectNamespace
  readonly EuTenant: DurableObjectNamespace
  readonly GlobalTenant: DurableObjectNamespace
  readonly Foreign: DurableObjectNamespace
  readonly Unbound: DurableObjectNamespace
}
const env = {
  OrdersTenant: recordingNamespace(),
  EuTenant: recordingNamespace(),
  GlobalTenant: recordingNamespace(),
  Foreign: recordingNamespace(),
} as TestEnv

const spec = {
  name: "acme-orders",
  tenant: { keyPattern: "org:<ulid>" },
  owns: {
    durableObjects: [
      { binding: "OrdersTenant", className: "OrdersTenant", jurisdiction: "us" },
      { binding: "EuTenant", className: "EuTenant", jurisdiction: "eu" },
      { binding: "GlobalTenant", className: "GlobalTenant", jurisdiction: "global" },
      { binding: "Unbound", className: "Unbound", jurisdiction: "us" },
    ],
  },
  doors: {
    rpc: { door: "srn:door:acme-orders/rpc" },
    bound: { door: "srn:door:acme-orders/bound", exposure: "binding" },
    tick: { door: "srn:door:acme-orders/tick", exposure: "cron" },
  },
} as const satisfies HeraServiceSpec

/** A worker whose every door looks up the binding it is given. */
const workerFor = (service: typeof spec) =>
  createWorker<TestEnv>()(service, {
    rpc: (ctx, binding: keyof TestEnv) => ctx.tenantDo(binding),
    bound: (ctx, binding: keyof TestEnv) => ctx.tenantDo(binding),
    tick: (ctx, binding: keyof TestEnv) => ctx.tenantDo(binding),
  })
const worker = workerFor(spec)

/** The code and reason of a dispatch's refusal, or what it answered. */
const outcome = (effect: Effect.Effect<unknown, unknown>) =>
  Effect.runPromise(
    Effect.match(effect, {
      onSuccess: (value): unknown => value,
      onFailure: (error): unknown => {
        const refusal = error as { readonly code: string; readonly reason?: string }
        return [refusal.code, refusal.reason]
      },
    })
  )

describe("createWorker", () => {
  // admits: integration: the object name and jurisdiction a binding resolves to come from the spec at run time; its type carries neither
  it("addresses the org's own object in the jurisdiction the spec declares", async () => {
    const at = { env, org }
    expect(await outcome(worker.dispatch("rpc", at, "OrdersTenant"))).toEqual({ jurisdictions: ["us"], name: `org:${org}` })
    expect(await outcome(worker.dispatch("rpc", at, "EuTenant"))).toEqual({ jurisdictions: ["eu"], name: `org:${org}` })
    expect(await outcome(worker.dispatch("rpc", at, "GlobalTenant"))).toEqual({ jurisdictions: [], name: `org:${org}` })
  })

  // admits: algorithmic: the refusal order of a lookup; a binding the env holds but the service does not own must not resolve
  it("refuses a Durable Object that is not owned, not bound or not scoped to an org", async () => {
    expect(await outcome(worker.dispatch("rpc", { env, org }, "Foreign"))).toEqual(["forbidden", "binding_not_owned"])
    expect(await outcome(worker.dispatch("rpc", { env, org }, "Unbound"))).toEqual(["durable_object_unavailable", "binding_missing"])
    const { tenant: _tenant, ...untenanted } = spec
    expect(await outcome(workerFor(untenanted as typeof spec).dispatch("rpc", { env, org }, "OrdersTenant"))).toEqual([
      "forbidden",
      "tenant_not_org_scoped",
    ])
  })

  // admits: algorithmic: which doors may run without an org, and that a malformed one never reaches a handler
  it("refuses a malformed org, and a missing one on a service-binding door", async () => {
    let ran = 0
    const counting = createWorker<TestEnv>()(spec, {
      rpc: () => Effect.sync(() => ++ran),
      bound: () => Effect.sync(() => ++ran),
      tick: (ctx) => Effect.sync(() => [ctx.org, ++ran]),
    })
    const refused = (org: unknown, door: "rpc" | "bound" | "tick" = "rpc") =>
      outcome(counting.dispatch(door, { env, org: org as OrgId }))
    for (const malformed of ["", "acme", `org:${org}`, `${org}:run:1`, 7, undefined]) {
      expect((await refused(malformed)) as Array<unknown>).toContain("invalid_subject")
      expect((await refused(malformed, "tick")) as Array<unknown>).toContain("invalid_subject")
    }
    expect((await refused(null)) as Array<unknown>).toContain("invalid_subject")
    expect((await refused(null, "bound")) as Array<unknown>).toContain("invalid_subject")
    expect(ran).toBe(0)
    expect(await refused(null, "tick")).toEqual([null, 1])
    expect((await outcome(worker.dispatch("tick", { env, org: null }, "OrdersTenant"))) as Array<unknown>).toContain("invalid_subject")
  })

  // admits: algorithmic: a client is built on first read, once per invocation, so an unread one with no binding breaks nothing
  it("builds a declared client when a handler first reads it", async () => {
    const built: Array<string> = []
    const withClients = createWorker<TestEnv>()(
      { ...spec, doors: { rpc: spec.doors.rpc }, clients: { ledger: { to: "srn:svc:acme-ledger" }, broken: { to: "srn:svc:acme-broken" } } },
      { rpc: (ctx) => Effect.sync(() => [ctx.clients.ledger, ctx.clients.ledger, Object.keys(ctx.clients)]) },
      {
        clients: {
          ledger: (_env: TestEnv) => built.push("ledger"),
          broken: (_env: TestEnv): number => {
            throw new Error("no binding")
          },
        },
      }
    )
    expect(await outcome(withClients.dispatch("rpc", { env, org }))).toEqual([1, 1, ["ledger", "broken"]])
    expect(await outcome(withClients.dispatch("rpc", { env, org }))).toEqual([2, 2, ["ledger", "broken"]])
  })

  // admits: algorithmic: a spec widened to `HeraServiceSpec`, or a JavaScript caller, passes tsc with keys that disagree
  it("throws at construction when handlers or clients disagree with the spec", () => {
    const untyped = createWorker as unknown as (...args: ReadonlyArray<unknown>) => unknown
    const door = () => Effect.void
    const handlers = { rpc: door, bound: door, tick: door }
    expect(() => untyped(spec, { rpc: door, bound: door, extra: door })).toThrow(/handlers .*missing: tick; undeclared: extra/)
    expect(() => untyped(spec, handlers, { clients: { ledger: door } })).toThrow(/clients .*undeclared: ledger/)
    expect(() => untyped({ ...spec, clients: { ledger: { to: "srn:svc:acme-ledger" } } }, handlers)).toThrow(/clients .*missing: ledger/)
  })

  // admits: integration: dispatch inside rpcMethod, the documented boundary: a refusal keeps its code and a defect is scrubbed
  it("crosses an rpcMethod with its refusal's code, and a defect as unavailable", async () => {
    const call = (binding: string) =>
      Hera.rpcMethod({
        name: "lookup",
        service: "orders",
        handler: () => worker.dispatch("rpc", { env, org }, binding as keyof TestEnv),
      })()
    expect(await call("Foreign")).toMatchObject({ ok: false, status: 403, code: "forbidden" })
    expect(await call("OrdersTenant")).toMatchObject({ ok: true, value: { name: `org:${org}` } })
    const dying = createWorker<TestEnv>()(
      { name: "acme-notes", doors: { rpc: { door: "srn:door:acme-notes/rpc" } } },
      { rpc: () => Effect.die(new Error("token=hunter2")) }
    )
    const reply = await Hera.rpcMethod({ name: "die", service: "notes", handler: () => dying.dispatch("rpc", { env, org }) })()
    expect(reply).toMatchObject({ ok: false, status: 503, code: "notes_unavailable" })
    expect(JSON.stringify(reply)).not.toContain("hunter2")
  })

  // admits: integration: the default export of an unrouted Worker answers problem+json, not a page
  it("answers 404 problem+json on fetch", async () => {
    const response = worker.fetch()
    expect([response.status, response.headers.get("content-type")]).toEqual([404, "application/problem+json; charset=utf-8"])
    expect(await response.json()).toMatchObject({ code: "not_found" })
  })
})
