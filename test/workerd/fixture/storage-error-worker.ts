import { WorkerEntrypoint } from "cloudflare:workers"
import * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"
import { createHeraLogger, ErrorSlug, Hera, HeraError, HeraHttpError, type HeraRpcResult, RateLimitedError } from "../../../src/index.js"
import { TenantDurableObject } from "../../../src/server/durable-object/index.js"

interface Env {
  readonly LEDGER: DurableObjectNamespace<Ledger>
  readonly RAW: Service<typeof RawEntrypoint>
}

const lines: Array<string> = []
const logger = createHeraLogger({
  service: "ledger",
  errorMessages: "scrubbed",
  sink: (line) => void lines.push(line),
})

/** Declares its own `cause`, beside an `internal` field. */
class ImportFailedError extends HeraError.define("ImportFailedError", {
  code: "internal_error",
  fields: { step: Schema.String, reason: Schema.String, cause: Schema.optional(Schema.Unknown) },
  internal: ["reason"],
}) {}

const HELD = "held in process"
const makers = {
  cause: () => HeraError.internal("Import failed", { cause: new Error(HELD) }),
  defined: () => new ImportFailedError({ step: "parse", reason: HELD, cause: new Error(HELD) }),
  http: () =>
    new HeraHttpError({
      reason: "HttpStatusError",
      slug: ErrorSlug.make("http-status-error"),
      url: "https://upstream.test/v1",
      method: "POST",
      status: 502,
      body: HELD,
      graphqlErrors: [{ message: HELD }],
      cause: new Error(HELD),
    }),
  limited: () =>
    new RateLimitedError({
      slug: ErrorSlug.make("http-rate-limited"),
      status: 429,
      url: "https://upstream.test/v1",
      method: "POST",
      retryAfterSeconds: 7,
      retryAfterMs: 7000,
      body: HELD,
    }),
}
type Made = keyof typeof makers

export class RawEntrypoint extends WorkerEntrypoint<Env> {
  async fail(kind: Made): Promise<void> {
    throw makers[kind]()
  }
}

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

  /** Rejects with the typed error itself, as a method that skips `Hera.rpcMethod` does. */
  spendRaw(): Promise<void> {
    return Effect.runPromise(this.spend())
  }

  async fail(kind: Made): Promise<void> {
    throw makers[kind]()
  }

  /** What code in the object reads of the same errors. */
  async held(): Promise<unknown> {
    const sql = await this.spendRaw().catch((error: unknown) => error as { reason: string; internalFields: unknown })
    const defined = makers.defined()
    const http = makers.http()
    return {
      sql: [sql?.reason, sql?.internalFields],
      cause: String(makers.cause().cause),
      defined: [defined.reason, String(defined.cause), defined.internalFields],
      http: [http.body, http.graphqlErrors, String(http.cause)],
      limited: makers.limited().body,
    }
  }

  lines(): ReadonlyArray<string> {
    return [...lines]
  }
}

/** What the caller of `fail` is sent, for each error. */
const sentByEach = async (stub: { fail(kind: Made): Promise<unknown> }): Promise<Record<Made, unknown>> => ({
  cause: await sent(stub.fail("cause")),
  defined: await sent(stub.fail("defined")),
  http: await sent(stub.fail("http")),
  limited: await sent(stub.fail("limited")),
})

/** Every own property the caller was sent, `stack` and `cause` included. */
const sent = (call: Promise<unknown>): Promise<unknown> =>
  call.then(
    () => "resolved",
    (error: object) =>
      Object.fromEntries(
        Reflect.ownKeys(error).map((key) => {
          const value: unknown = Reflect.get(error, key)
          return [String(key), value instanceof Error ? String(value) : value]
        })
      )
  )

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const ledger = env.LEDGER.getByName("org:01ARZ3NDEKTSV4RRFFQ69G5FAV")
    switch (new URL(request.url).pathname) {
      case "/rpc":
        return Response.json(await ledger.spendRpc())
      case "/raw":
        return Response.json({
          sql: await sent(ledger.spendRaw()),
          object: await sentByEach(ledger),
          entrypoint: await sentByEach(env.RAW),
        })
      case "/held":
        return Response.json(await ledger.held())
      case "/lines":
        return Response.json(await ledger.lines())
      default:
        return ledger.fetch(request)
    }
  },
} satisfies ExportedHandler<Env>
