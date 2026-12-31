// A Worker wired from a published-package `defineService` spec, as a consumer's `src/index.ts` is.
import { DurableObject, WorkerEntrypoint } from "cloudflare:workers"
import * as Effect from "effect/Effect"
import { defineArchetype, defineClient, defineDoor, defineDurableObject, defineService, defineTenant } from "@sibylline-labs/pragma/contracts"
import { constantTimeEqual, createWorker, Hera, HeraError, type HeraDoorContext, type HeraRpcResult, type HeraVerifiedOrg, type OrgId } from "../../../src/index.js"
import { verifier } from "../../../src/server/v1/index.js"

export class OrdersTenant extends DurableObject {
  whoami(): string | undefined {
    return this.ctx.id.name
  }
}

/** The service the store below calls. */
export class LedgerEntrypoint extends WorkerEntrypoint {
  total(id: string): Promise<HeraRpcResult<string>> {
    return Hera.rpcMethod({ name: "total", service: "ledger", handler: () => Effect.succeed(`total:${id}`) })()
  }
}

/** The one caller of the `ledger` client. */
export class VaultStore extends DurableObject<Env> {
  total(id: string): Promise<HeraRpcResult<string>> {
    return Hera.rpcMethod({ name: "total", service: "vault", handler: () => Hera.rpcClient(this.env.LEDGER).total(id) })()
  }
}

interface Env {
  readonly VaultStore: DurableObjectNamespace<VaultStore>
  readonly LEDGER: Service<LedgerEntrypoint>
  readonly OrdersTenant: DurableObjectNamespace<OrdersTenant>
  readonly ForeignTenant: DurableObjectNamespace<OrdersTenant>
  readonly CALLER_KEY: string
  /** The org `CALLER_KEY` was issued to. */
  readonly CALLER_ORG: OrgId
}

const service = defineService("acme-orders", {
  archetype: defineArchetype("DomainWorker", { summary: "One domain." }),
  tenant: defineTenant("OrgTenant", { keyPattern: "org:<ulid>", jurisdiction: "us", wrapper: "usNamespace" }),
  owns: {
    durableObjects: [
      defineDurableObject({ binding: "OrdersTenant", className: "OrdersTenant", jurisdiction: "us" }),
    ],
  },
  doors: { rpc: defineDoor({ door: "srn:door:acme-orders/rpc", accepts: ["srn:obj:acme/org#ctx"] }) },
})

const orders = createWorker<Env>()(service, {
  rpc: (ctx, binding: "OrdersTenant" | "ForeignTenant") =>
    Hera.fn("orders.whoami")(function* () {
      const tenant = yield* ctx.tenantDo(binding)
      return yield* Effect.promise(async () => await tenant.whoami())
    })(),
})

const callerOrg = Hera.verifiedOrg(
  verifier(
    {
      name: "Orders.callerOrg",
      from: ["srn:obj:acme-orders/caller#presented"],
      to: "srn:obj:acme-orders/caller#verified",
      anchor: "srn:secret:acme-orders/caller-key",
    },
    (env: Env, key: string) =>
      constantTimeEqual(key, env.CALLER_KEY) ? Effect.succeed({ orgId: env.CALLER_ORG }) : Effect.fail(HeraError.unauthorized())
  )
)

const kioskDoors = { rpc: defineDoor({ door: "srn:door:acme-kiosk/rpc", accepts: [] }) }
const kioskHandlers = {
  rpc: (ctx: HeraDoorContext<Env, object>, input: "org" | "fixed" | "tenantDo") =>
    Hera.fn("kiosk.rpc")(function* () {
      if (input === "org") return ctx.org
      const store = input === "fixed" ? ctx.env.OrdersTenant.getByName("kiosk") : yield* ctx.tenantDo("OrdersTenant")
      return yield* Effect.promise(async () => await store.whoami())
    })(),
}
const singleTenant = createWorker<Env>()(
  defineService("acme-kiosk", { archetype: service.archetype, tenant: service.tenant!, owns: service.owns!, doors: kioskDoors }),
  kioskHandlers,
  { singleTenant: { because: "One deployment serves one operator." } }
)
const untenanted = createWorker<Env>()({ name: "acme-feed", owns: service.owns, doors: kioskDoors }, kioskHandlers)

/** A service binding whose callers have no org. */
export class KioskEntrypoint extends WorkerEntrypoint<Env> {
  ask(worker: "singleTenant" | "untenanted", input: "org" | "fixed" | "tenantDo"): Promise<HeraRpcResult<string | null | undefined>> {
    const at = { env: this.env, org: null }
    return Hera.rpcMethod({
      name: "ask",
      service: "kiosk",
      handler: () => (worker === "singleTenant" ? singleTenant.dispatch("rpc", at, input) : untenanted.dispatch("rpc", at, input)),
    })()
  }

  /** The multi-tenant Worker asked with no org, with the compile error silenced. */
  orgless(): Promise<HeraRpcResult<string | undefined>> {
    return Hera.rpcMethod({
      name: "orgless",
      service: "orders",
      handler: () => orders.dispatch("rpc", { env: this.env, org: null as unknown as HeraVerifiedOrg }, "OrdersTenant"),
    })()
  }
}

export class OrdersEntrypoint extends WorkerEntrypoint<Env> {
  whoami(key: string, binding: "OrdersTenant" | "ForeignTenant"): Promise<HeraRpcResult<string | undefined>> {
    const { env } = this
    return Hera.rpcMethod({
      name: "whoami",
      service: "orders",
      handler: Hera.fn("orders.entry")(function* () {
        const org = yield* callerOrg(env, key)
        return yield* orders.dispatch("rpc", { env, org }, binding)
      }),
    })()
  }

  /** What an entrypoint that forwards its caller's org does, with the compile error silenced. */
  forwarded(orgId: unknown): Promise<HeraRpcResult<string | undefined>> {
    return Hera.rpcMethod({
      name: "forwarded",
      service: "orders",
      handler: () => orders.dispatch("rpc", { env: this.env, org: orgId as HeraVerifiedOrg }, "OrdersTenant"),
    })()
  }
}

const vault = createWorker<Env>()(
  defineService("acme-vault", {
    archetype: service.archetype,
    tenant: service.tenant!,
    owns: { durableObjects: [defineDurableObject({ binding: "VaultStore", className: "VaultStore", jurisdiction: "us" })] },
    doors: { rpc: defineDoor({ door: "srn:door:acme-vault/rpc", accepts: [] }) },
    clients: { ledger: defineClient({ to: "srn:svc:acme-ledger" }) },
  }),
  {
    rpc: {
      total: (ctx, id: string) =>
        Hera.fn("vault.total")(function* () {
          return yield* Hera.rpcClient(yield* ctx.tenantDo("VaultStore")).total(id)
        })(),
      clients: (ctx) => Effect.succeed(Object.keys(ctx.clients)),
    },
  },
  { durableObjectClients: { VaultStore: ["ledger"] } }
)

/** A door with several methods, whose Durable Object makes the Worker's one outbound call. */
export class VaultEntrypoint extends WorkerEntrypoint<Env> {
  ask(key: string, method: "total" | "clients", id: string): Promise<HeraRpcResult<string | Array<string>>> {
    const { env } = this
    return Hera.rpcMethod({
      name: "ask",
      service: "vault",
      handler: Hera.fn("vault.entry")(function* () {
        const org = yield* callerOrg(env, key)
        return yield* vault.dispatch("rpc", { env, org, method }, id)
      }),
    })()
  }

  /** The same door asked with no org, with the compile error silenced. */
  orgless(): Promise<HeraRpcResult<string>> {
    return Hera.rpcMethod({
      name: "orgless",
      service: "vault",
      handler: () => vault.dispatch("rpc", { env: this.env, org: null as unknown as HeraVerifiedOrg, method: "total" }, "a"),
    })()
  }
}

export default orders
