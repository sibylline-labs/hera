import * as Effect from "effect/Effect"
import { createHeraLogger, Hera, type HeraRpcResult } from "../../../src/index.js"
import { TenantDurableObject } from "../../../src/server/durable-object/index.js"

interface Env {
  readonly LEDGER: DurableObjectNamespace<Ledger>
}

const lines: Array<string> = []
const logger = createHeraLogger({
  service: "ledger",
  errorMessages: "scrubbed",
  sink: (line) => void lines.push(line),
})

export class Ledger extends TenantDurableObject.configure<Env>({
  service: "ledger",
  migrations: [
    {
      version: 1,
      name: "001_seen",
      sql: "CREATE TABLE seen (member_id TEXT NOT NULL, jti TEXT NOT NULL, UNIQUE (member_id, jti))",
    },
  ],
}) {
  private readonly spend = () =>
    this.db
      .transactSync(function* (tx) {
        yield* tx.exec("INSERT INTO seen (member_id, jti) VALUES (?, ?)", ["m1", "j1"])
        yield* tx.exec("INSERT INTO seen (member_id, jti) VALUES (?, ?)", ["m1", "j1"])
      })
      .pipe(Effect.tapError((error) => logger.error("ledger.spend_failed", { error })))

  spendRpc(): Promise<HeraRpcResult<void>> {
    return Hera.rpcMethod({ name: "spend", service: "ledger", handler: this.spend })()
  }

  override fetch(request: Request): Promise<Response> {
    return Hera.publicRoute({ name: "Ledger.spend", service: "ledger", handler: this.spend }).handle(request)
  }

  lines(): ReadonlyArray<string> {
    return [...lines]
  }
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const ledger = env.LEDGER.getByName("org:01ARZ3NDEKTSV4RRFFQ69G5FAV")
    switch (new URL(request.url).pathname) {
      case "/rpc":
        return Response.json(await ledger.spendRpc())
      case "/lines":
        return Response.json(await ledger.lines())
      default:
        return ledger.fetch(request)
    }
  },
} satisfies ExportedHandler<Env>
