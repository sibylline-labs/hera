import { Hera } from "../../../../../../src/index"
import service from "../pragma"

interface Env {
  readonly LEDGER: { total(id: string): Promise<{ readonly ok: true; readonly value: number }> }
}

export const kiosk = Hera.createWorker<Env>()(
  service,
  { search: (ctx, id: string) => ctx.clients.ledger.total(id) },
  {
    clients: { ledger: (env: Env) => Hera.rpcClient(env.LEDGER) },
    singleTenant: { because: "Each kiosk deployment serves one operator, and its callers have no org." },
  }
)
