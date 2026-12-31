import * as Effect from "effect/Effect"
import { Hera } from "../../../../../../src/index"
import service from "../pragma"

interface Env {
  readonly HooksTenant: DurableObjectNamespace
  readonly REGION: string
}

export const hooks = Hera.createWorker<Env>()(
  service,
  {
    rpc: (ctx) => ctx.tenantDo("HooksTenant"),
    hook: (ctx, delivery: { readonly id: string }) => Effect.succeed({ org: ctx.org, id: delivery.id }),
    sweep: (ctx) => Effect.succeed(ctx.clients.events.region),
  },
  { clients: { events: (env: Env) => ({ region: env.REGION }) } }
)
