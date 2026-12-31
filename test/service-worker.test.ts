import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import * as Schema from "effect/Schema"
import { describe, expect, it } from "vitest"
import { createWorker, Hera, HeraError, type HeraServiceDoor, type HeraServiceSpec, type HeraVerifiedOrg, OrgId } from "../src/index.js"
import { SAMPLE_IDS } from "../src/testing/index.js"
import { verifier } from "../src/server/v1/index.js"
import { proveOrg } from "./fixtures/verified-org.js"
import { hooks } from "./fixtures/pragma-estate/apps/acme-hooks/src/index.js"

const orgId = SAMPLE_IDS.orgId
const org = proveOrg(orgId)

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
    expect(await outcome(worker.dispatch("rpc", at, "OrdersTenant"))).toEqual({ jurisdictions: ["us"], name: `org:${orgId}` })
    expect(await outcome(worker.dispatch("rpc", at, "EuTenant"))).toEqual({ jurisdictions: ["eu"], name: `org:${orgId}` })
    expect(await outcome(worker.dispatch("rpc", at, "GlobalTenant"))).toEqual({ jurisdictions: [], name: `org:${orgId}` })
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

  // admits: algorithmic: which values prove an org, for a caller tsc did not check or a cast silenced; a refused one never reaches a handler
  it("refuses every org no verifier proved, and a missing one on a service-binding door", async () => {
    let ran = 0
    const counting = createWorker<TestEnv>()(spec, {
      rpc: (ctx) => Effect.sync(() => [ctx.org, ++ran]),
      bound: () => Effect.sync(() => ++ran),
      tick: (ctx) => Effect.sync(() => [ctx.org, ++ran]),
    })
    const refused = (given: unknown, door: "rpc" | "bound" | "tick" = "rpc") =>
      outcome(counting.dispatch(door, { env, org: given as HeraVerifiedOrg }))
    const Rebuilt = org.constructor as new (value: unknown) => object
    const forged: ReadonlyArray<unknown> = [
      orgId,
      { orgId },
      { ...org, orgId },
      Object.assign(Object.create(org) as object, { orgId }),
      Object.assign(Object.create(Object.getPrototypeOf(org) as object) as object, { orgId }),
      new Rebuilt(orgId),
      new Proxy(org, {}),
      structuredClone(org),
      "",
      `org:${orgId}`,
      7,
      undefined,
    ]
    for (const given of forged) {
      expect((await refused(given)) as Array<unknown>).toContain("invalid_subject")
      expect((await refused(given, "tick")) as Array<unknown>).toContain("invalid_subject")
    }
    expect((await refused(null)) as Array<unknown>).toContain("invalid_subject")
    expect((await refused(null, "bound")) as Array<unknown>).toContain("invalid_subject")
    expect(ran).toBe(0)
    expect(await refused(org)).toEqual([orgId, 1])
    expect(await refused(null, "tick")).toEqual([null, 2])
    expect((await outcome(worker.dispatch("tick", { env, org: null }, "OrdersTenant"))) as Array<unknown>).toContain("invalid_subject")
  })

  // admits: algorithmic: the rule reads the spec's `tenant` at run time, which a published `defineService` value's type hides
  it("runs a service-binding door without an org when the service declares no tenant", async () => {
    const { tenant: _tenant, ...untenanted } = spec
    const reach = createWorker<TestEnv>()(untenanted, {
      rpc: (ctx) => Effect.succeed([ctx.org]),
      bound: (ctx, binding: keyof TestEnv) => ctx.tenantDo(binding),
      tick: () => Effect.void,
    })
    expect(await outcome(reach.dispatch("rpc", { env, org: null }))).toEqual([null])
    expect(await outcome(reach.dispatch("rpc", { env, org }))).toEqual([orgId])
    for (const given of [orgId, { orgId }, undefined]) {
      expect((await outcome(reach.dispatch("rpc", { env, org: given as unknown as HeraVerifiedOrg }))) as Array<unknown>).toContain("invalid_subject")
    }
    expect((await outcome(reach.dispatch("bound", { env, org: null }, "OrdersTenant"))) as Array<unknown>).toContain("invalid_subject")
    expect(await outcome(reach.dispatch("bound", { env, org: null }, "Foreign"))).toEqual(["forbidden", "binding_not_owned"])
  })

  // admits: algorithmic: which orgs each rule takes, for a caller tsc did not check or a cast silenced
  it("takes no org on any door of a singleTenant Worker, and needs one on the same spec without it", async () => {
    let ran = 0
    const handlers = {
      rpc: () => Effect.sync(() => ++ran),
      bound: () => Effect.sync(() => ++ran),
      tick: () => Effect.sync(() => ++ran),
    }
    const single = createWorker<TestEnv>()(spec, handlers, { singleTenant: { because: "one deployment serves one operator" } })
    const doors = ["rpc", "bound", "tick"] as const
    for (const door of doors) {
      for (const given of [org, orgId, { orgId }, undefined]) {
        expect((await outcome(single.dispatch(door, { env, org: given as unknown as null }))) as Array<unknown>).toContain("invalid_subject")
      }
    }
    expect((await outcome(createWorker<TestEnv>()(spec, handlers).dispatch("rpc", { env, org: null as unknown as HeraVerifiedOrg }))) as Array<unknown>).toContain("invalid_subject")
    expect(ran).toBe(0)
    for (const door of doors) await outcome(single.dispatch(door, { env, org: null }))
    expect(ran).toBe(3)
  })

  // admits: integration: `verifier` keeps no brand at run time, so its refusal and a payload with a malformed org must both stop short of a proof
  it("proves an org only from a verifier that succeeded with a valid one", async () => {
    const callerOrg = Hera.verifiedOrg(
      verifier(
        {
          name: "Orders.callerOrg",
          from: ["srn:obj:acme-orders/caller#presented"],
          to: "srn:obj:acme-orders/caller#verified",
          anchor: "srn:secret:acme-orders/caller-key",
        },
        (token: string) => (token.startsWith("signed:") ? Effect.succeed({ orgId: token.slice(7) as OrgId }) : Effect.fail(HeraError.unauthorized()))
      )
    )
    const reach = (token: string) =>
      outcome(Effect.flatMap(callerOrg(token), (proven) => worker.dispatch("rpc", { env, org: proven }, "OrdersTenant")))
    expect(await reach(`signed:${orgId}`)).toMatchObject({ name: `org:${orgId}` })
    expect((await reach(orgId)) as Array<unknown>).toContain("unauthorized")
    expect((await reach("signed:acme")) as Array<unknown>).toContain("invalid_subject")
  })

  // admits: integration: an RPC method builds its tenant context from its caller's input, and an authed route with no `resolveAuth` reads that context
  it("takes a route's proof when the route resolved its caller, not when it inherited an RPC input", async () => {
    const handler = (ctx: { readonly verifiedOrg: HeraVerifiedOrg }) =>
      worker.dispatch("rpc", { env, org: ctx.verifiedOrg }, "OrdersTenant")
    const request = () => new Request("https://orders.test/")
    const resolved = Hera.authedRoute({
      resolveAuth: (_request, base) => ({ requestId: base.requestId, orgId, actorId: Option.none(), service: "orders" }),
      handler,
    })
    expect(await (await resolved(request())).json()).toMatchObject({ name: `org:${orgId}` })

    const inherited = Hera.authedRoute({ handler })
    const laundered = await Hera.rpcMethod({
      name: "launder",
      service: "orders",
      input: Schema.Struct({ orgId: OrgId }),
      handler: () => inherited.toEffect(request()),
    })({ orgId })
    expect(laundered).toMatchObject({ ok: false, status: 400, code: "invalid_subject" })
  })

  // admits: integration: a published `defineService` value keeps an open webhook's and a cron's exposure at run time, so both run with no org
  it("runs an open webhook door and a cron door without an org", async () => {
    const at = { env: { HooksTenant: recordingNamespace(), REGION: "us" }, org: null }
    expect(await outcome(hooks.dispatch("hook", at, { id: "dlv_1" }))).toEqual({ org: null, id: "dlv_1" })
    expect(await outcome(hooks.dispatch("sweep", at))).toBe("us")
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

  // admits: algorithmic: which keys still need a factory is computed from the option at run time
  it("leaves a client that only an owned Durable Object calls out of the factories and ctx.clients", async () => {
    const twoClients = { ...spec, doors: { rpc: spec.doors.rpc }, clients: { ledger: { to: "srn:svc:acme-ledger" }, stock: { to: "srn:svc:acme-stock" } } } as const
    const keys = { rpc: (ctx: { readonly clients: object }) => Effect.succeed(Object.keys(ctx.clients)) }
    const one = createWorker<TestEnv>()(twoClients, keys, { clients: { ledger: (_env: TestEnv) => 1 }, durableObjectClients: { OrdersTenant: ["stock"] } })
    expect(await outcome(one.dispatch("rpc", { env, org }))).toEqual(["ledger"])
    const none = createWorker<TestEnv>()(twoClients, keys, { durableObjectClients: { OrdersTenant: ["stock"], EuTenant: ["ledger", "stock"] } })
    expect(await outcome(none.dispatch("rpc", { env, org }))).toEqual([])
  })

  // admits: algorithmic: a widened spec or a JavaScript caller passes tsc with a binding, a key or a factory that disagrees
  it("throws at construction when durableObjectClients disagrees with the spec", () => {
    const build = (durableObjectClients: unknown, clients: object = {}, owns: object = spec.owns) => () =>
      (createWorker as unknown as (...args: ReadonlyArray<unknown>) => unknown)(
        { name: "acme-vault", owns, doors: { rpc: spec.doors.rpc }, clients: { ledger: { to: "srn:svc:acme-ledger" }, stock: { to: "srn:svc:acme-stock" } } },
        { rpc: () => Effect.void },
        { clients, durableObjectClients }
      )
    const factory = () => 1
    expect(build({ OrdersTenant: ["ledger", "stock"] })).not.toThrow()
    expect(build({ OrdersTenant: ["stock"] })).toThrow(/clients .*missing: ledger/)
    expect(build({ Foreign: ["ledger", "stock"] })).toThrow(/does not own \(Foreign\)/)
    expect(build({ OrdersTenant: ["ledger", "stock"] }, {}, {})).toThrow(/does not own \(OrdersTenant\)/)
    expect(build({ OrdersTenant: ["ledger", "stock", "accounts"] })).toThrow(/does not declare \(accounts\)/)
    expect(build({ OrdersTenant: ["toString"] }, { ledger: factory, stock: factory })).toThrow(/does not declare \(toString\)/)
    expect(build({ OrdersTenant: ["ledger", "stock"] }, { ledger: factory })).toThrow(/`clients` builds for the Worker \(ledger\)/)
    for (const given of [null, true, "stock", ["ledger", "stock"], { OrdersTenant: "stock" }, { OrdersTenant: undefined }]) {
      expect(build(given, { ledger: factory, stock: factory })).toThrow(/`durableObjectClients` must/)
    }
  })

  // admits: algorithmic: the name may be a run-time string, and an inherited one such as `toString` must reach nothing
  it("runs the method an invocation names, under its door's org rule", async () => {
    let ran = 0
    const methods = createWorker<TestEnv>()(spec, {
      rpc: { echo: (ctx, text: string) => Effect.sync(() => [ctx.org, text, ++ran]), count: () => Effect.sync(() => ++ran) },
      bound: () => Effect.sync(() => ++ran),
      tick: { count: () => Effect.sync(() => ++ran) },
    })
    const loose = methods.dispatch as unknown as (door: string, at: object, input?: unknown) => Effect.Effect<unknown, unknown>
    for (const method of ["toString", "constructor", "__proto__", "refund", "", 0, null, undefined]) {
      expect(await outcome(loose("rpc", { env, org, method }))).toEqual(["not_found", undefined])
    }
    expect(await outcome(loose("bound", { env, org, method: "call" }))).toEqual(["not_found", undefined])
    for (const given of [null, orgId, { orgId }]) {
      expect((await outcome(loose("rpc", { env, org: given, method: "count" }))) as Array<unknown>).toContain("invalid_subject")
    }
    expect(ran).toBe(0)
    expect(await outcome(methods.dispatch("rpc", { env, org, method: "echo" }, "a"))).toEqual([orgId, "a", 1])
    expect(await outcome(methods.dispatch("tick", { env, org: null, method: "count" }))).toBe(2)
  })

  // admits: algorithmic: a JavaScript caller passes tsc, and an empty map satisfies the type
  it("throws at construction when a door has neither a handler nor a map of them", () => {
    const build = (rpc: unknown) => () =>
      (createWorker as unknown as (...args: ReadonlyArray<unknown>) => unknown)({ name: "acme-notes", doors: { rpc: spec.doors.rpc } }, { rpc })
    for (const given of [undefined, null, 7, {}, { list: 7 }, { list: () => Effect.void, add: undefined }]) {
      expect(build(given)).toThrow(/the `rpc` door needs a handler, or a map of named handlers/)
    }
    expect(build({ list: () => Effect.void })).not.toThrow()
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

  // admits: algorithmic: a widened spec or a JavaScript caller passes tsc with an open door whose exposure only the Worker's config states
  it("throws at construction when an open door leaves out its exposure", () => {
    const build = (door: HeraServiceDoor) => {
      const widened: HeraServiceSpec = { name: "acme-hooks", doors: { hook: door } }
      return () => (createWorker as unknown as (...args: ReadonlyArray<unknown>) => unknown)(widened, { hook: () => Effect.void })
    }
    const open = { because: "signed by its sender" }
    expect(build({ door: "srn:door:acme-hooks/hook", open })).toThrow(/must state its `exposure` \(unstated: hook\)/)
    expect(build({ door: "srn:door:acme-hooks/hook", open, exposure: "binding" })).not.toThrow()
    expect(build({ door: "srn:door:acme-hooks/hook" })).not.toThrow()
  })

  // admits: algorithmic: a blank string is a `string`, and a widened or JavaScript caller passes tsc with less
  it("throws at construction when singleTenant gives no reason", () => {
    const build = (singleTenant: unknown) => () =>
      (createWorker as unknown as (...args: ReadonlyArray<unknown>) => unknown)(
        { name: "acme-kiosk", doors: { rpc: { door: "srn:door:acme-kiosk/rpc" } } },
        { rpc: () => Effect.void },
        { singleTenant }
      )
    for (const given of [true, null, "yes", {}, { because: "" }, { because: " " }, { because: 7 }]) {
      expect(build(given)).toThrow(/`singleTenant` must say why/)
    }
    expect(build({ because: "one operator" })).not.toThrow()
    expect(build(undefined)).not.toThrow()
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
    expect(await call("OrdersTenant")).toMatchObject({ ok: true, value: { name: `org:${orgId}` } })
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
