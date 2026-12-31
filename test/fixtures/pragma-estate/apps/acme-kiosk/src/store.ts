import { DurableObject } from "cloudflare:workers"
import { Hera, type HeraRpcResult } from "../../../../../../src/index"

interface StoreEnv {
  readonly STOCK: { count(id: string): Promise<HeraRpcResult<number>> }
}

/** The one caller of the `stock` client. */
export class KioskStore extends DurableObject<StoreEnv> {
  inStock(id: string): Promise<HeraRpcResult<number>> {
    return Hera.rpcMethod({ name: "inStock", service: "kiosk", handler: () => Hera.rpcClient(this.env.STOCK).count(id) })()
  }
}
