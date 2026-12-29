import * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"
import { HeraDurableCache, TenantDurableObject } from "../../../src/server/durable-object/index.js"
import { makeTestSqlCost } from "../../../src/testing/sql-cost/index.js"

interface Env {
  readonly ORG: DurableObjectNamespace<CacheOrg>
}

const Plan = Schema.Struct({ name: Schema.String, readAt: Schema.Date })

const cost = makeTestSqlCost()

/** Holds an upstream answer for 1 ms in memory and storage, and for a day against an outage. */
export class CacheOrg extends TenantDurableObject.configure<Env>({
  service: "workerd-durable-cache",
  sqlCost: cost.options,
}) {
  readonly born = crypto.randomUUID()
  private readonly plans = HeraDurableCache.tiered({
    db: this.db,
    namespace: "plans",
    schema: Plan,
    ttlMs: 1,
    staleIfErrorMs: 86_400_000,
    lookup: (key: string) =>
      Effect.tryPromise({
        try: async () => {
          const response = await fetch(`https://upstream.test/${key}`)
          if (!response.ok) throw new Error("upstream")
          return { name: await response.text(), readAt: new Date() }
        },
        catch: () => "unavailable" as const,
      }),
  })

  async read(key: string): Promise<string> {
    return this.runWithTenantCtx(
      Effect.match(this.plans.get(key), { onSuccess: (plan) => plan.name, onFailure: (error) => `failed: ${error}` }),
    )
  }

  /** The frame samples of a refresh and of a new key, each written to a namespace at its default cap. */
  async writeWhenFull() {
    const full = HeraDurableCache.make({ db: this.db, namespace: "full", schema: Schema.String, ttlMs: 86_400_000 })
    const set = async (key: string) => {
      cost.reset()
      await this.runWithTenantCtx(full.set(key, "v"))
      return cost.samples().filter((sample) => sample.kind === "frame")
    }
    for (let i = 0; i < HeraDurableCache.DEFAULT_MAX_ENTRIES; i += 1) await set(`k${i}`)
    const [refreshed, added] = [await set("k5"), await set("new")]
    const [row] = this.ctx.storage.sql.exec("SELECT count(*) AS n FROM _hera_cache WHERE namespace = 'full'").toArray()
    return { refreshed, added, rows: Number(row?.n) }
  }

  observe() {
    const found = this.ctx.storage.sql.exec("SELECT name FROM sqlite_master WHERE name = '_hera_cache'").toArray()
    return { born: this.born, table: found.length === 1 }
  }

  evict(): void {
    this.ctx.abort("evict")
  }
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url)
    const org = env.ORG.getByName("org:01ARZ3NDEKTSV4RRFFQ69G5FAV")
    if (url.pathname === "/read") return Response.json(await org.read("team"))
    if (url.pathname === "/full") return Response.json(await org.writeWhenFull())
    if (url.pathname === "/evict") await org.evict().catch(() => undefined)
    if (url.pathname === "/purge") await org.purgeStorage()
    return Response.json(url.pathname === "/observe" ? await org.observe() : null)
  },
} satisfies ExportedHandler<Env>
