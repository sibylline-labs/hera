// A Worker wired from a published-package `defineService` spec, as a consumer's `src/index.ts` is.
import { DurableObject, WorkerEntrypoint } from "cloudflare:workers"
import * as Effect from "effect/Effect"
import { defineArchetype, defineDoor, defineDurableObject, defineService, defineTenant } from "@sibylline-labs/pragma/contracts"
import { createWorker, Hera, type HeraRpcResult, type OrgId } from "../../../src/index.js"

export class OrdersTenant extends DurableObject {
  whoami(): string | undefined {
    return this.ctx.id.name
  }
}

interface Env {
  readonly OrdersTenant: DurableObjectNamespace<OrdersTenant>
  readonly ForeignTenant: DurableObjectNamespace<OrdersTenant>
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
  rpc: (ctx, binding: keyof Env) =>
    Hera.fn("orders.whoami")(function* () {
      const tenant = yield* ctx.tenantDo(binding)
      return yield* Effect.promise(async () => await tenant.whoami())
    })(),
})

export class OrdersEntrypoint extends WorkerEntrypoint<Env> {
  whoami(orgId: OrgId, binding: keyof Env): Promise<HeraRpcResult<string | undefined>> {
    return Hera.rpcMethod({
      name: "whoami",
      service: "orders",
      handler: () => orders.dispatch("rpc", { env: this.env, org: orgId }, binding),
    })()
  }
}

export default orders
