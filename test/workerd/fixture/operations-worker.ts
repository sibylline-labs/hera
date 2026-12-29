import * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"
import { HeraOperation, TenantDurableObject } from "../../../src/server/durable-object/index.js"

interface Env {
  readonly ORG: DurableObjectNamespace<OpsOrg>
}

const calls: Array<string> = []

/** Its first attempt finishes one step, then hangs until the timeout; the second finishes the chain. */
export class OpsOrg extends TenantDurableObject.configure<Env>({ service: "workerd-operations" }) {
  static readonly operations = {
    provision: HeraOperation.define({
      payload: Schema.Struct({ team: Schema.String }),
      result: Schema.Struct({ ticket: Schema.String, attempt: Schema.Number }),
      attemptTimeoutMs: 100,
      backoff: { baseDelayMs: 50 },
      run: ({ team }, ctx) =>
        Effect.gen(function* () {
          const ticket = yield* ctx.memoize(
            "create",
            Schema.String,
            Effect.sync(() => {
              calls.push("create")
              return `ticket-${team}`
            })
          )
          calls.push(`notify ${ctx.attempt}`)
          if (ctx.attempt === 1) yield* Effect.never
          return { ticket, attempt: ctx.attempt }
        }),
    }),
  }

  async provision(team: string): Promise<void> {
    await this.runWithTenantCtx(
      this.db.transactWithOutbox((tx) => tx.enqueueOperation({ id: "p1", op: "provision", payload: { team } }))
    )
  }

  observe() {
    return { calls, result: this.operations.getOperationResult("provision", "p1") }
  }
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url)
    const org = env.ORG.getByName("org:01ARZ3NDEKTSV4RRFFQ69G5FAV")
    if (url.pathname === "/provision") await org.provision("red")
    return Response.json(await org.observe())
  },
} satisfies ExportedHandler<Env>
