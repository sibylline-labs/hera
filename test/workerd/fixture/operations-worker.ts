import * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"
import { HeraOperation, TenantDurableObject } from "../../../src/server/durable-object/index.js"

interface Env {
  readonly ORG: DurableObjectNamespace<OpsOrg>
  readonly DEPLOY_VERSION: string
}

const calls: Array<string> = []

/** Its first attempt finishes one step, then hangs until the timeout; the second finishes the chain. */
export class OpsOrg extends TenantDurableObject.configure<Env>({ service: "workerd-operations" }) {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env, { deployVersion: env.DEPLOY_VERSION })
  }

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
    /** Answers its payload's length, then deletes itself. */
    measure: HeraOperation.define({
      payload: Schema.String,
      result: Schema.Number,
      retentionMs: 1_500,
      run: (text) => text.length,
    }),
    /** Works from version v2 on. */
    fixedInV2: HeraOperation.define({
      payload: Schema.String,
      result: Schema.String,
      maxAttempts: 1,
      run: (text, ctx, self: OpsOrg) =>
        self.env.DEPLOY_VERSION === "v1"
          ? Promise.reject(new Error("bug"))
          : `${text.length} in generation ${ctx.generation}`,
    }),
  }

  async provision(team: string): Promise<void> {
    await this.runWithTenantCtx(
      this.db.transactWithOutbox((tx) => tx.enqueueOperation({ id: "p1", op: "provision", payload: { team } }))
    )
  }

  async submit(op: string, payload: string): Promise<void> {
    await this.runWithTenantCtx(this.db.transactWithOutbox((tx) => tx.enqueueOperation({ id: op, op, payload })))
  }

  result(op: string) {
    return { calls: [], result: this.operations.getOperationResult(op, op) }
  }

  observe() {
    return { calls, result: this.operations.getOperationResult("provision", "p1") }
  }
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url)
    const org = env.ORG.getByName("org:01ARZ3NDEKTSV4RRFFQ69G5FAV")
    const op = url.searchParams.get("op")
    if (op !== null) {
      if (url.pathname === "/submit") await org.submit(op, "€".repeat(500_000))
      return Response.json(await org.result(op))
    }
    if (url.pathname === "/provision") await org.provision("red")
    return Response.json(await org.observe())
  },
} satisfies ExportedHandler<Env>
