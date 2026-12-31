import { Hera } from "../../../../../../src/index"
import service from "../pragma"
import type { KioskStore } from "./store"

interface Env {
  readonly KioskStore: DurableObjectNamespace<KioskStore>
  readonly LEDGER: { total(id: string): Promise<{ readonly ok: true; readonly value: number }> }
}

export const kiosk = Hera.createWorker<Env>()(
  service,
  {
    search: {
      total: (ctx, id: string) => ctx.clients.ledger.total(id),
      inStock: (ctx, id: string) => Hera.rpcClient(ctx.env.KioskStore.getByName("kiosk")).inStock(id),
    },
  },
  {
    clients: { ledger: (env: Env) => Hera.rpcClient(env.LEDGER) },
    durableObjectClients: { KioskStore: ["stock"] },
    singleTenant: { because: "Each kiosk deployment serves one operator, and its callers have no org." },
  }
)
