import { DurableObject } from "cloudflare:workers"
import * as Effect from "effect/Effect"
import { TenantDurableObject } from "../../../src/server/durable-object/index.js"

interface Env {
  readonly ORG: DurableObjectNamespace<DoorOrg>
  readonly LEDGER: DurableObjectNamespace<PurgeLedger>
}

/** Another object, told by `afterPurge` how many tables the purged one still held. */
export class PurgeLedger extends DurableObject {
  async note(tables: number): Promise<void> {
    await this.ctx.storage.put("tables", [...(await this.noted()), tables])
  }
  async noted(): Promise<Array<number>> {
    return (await this.ctx.storage.get<Array<number>>("tables")) ?? []
  }
}

/** One creating door and one non-creating door over the same table. */
export class DoorOrg extends TenantDurableObject.configure<Env>({
  service: "workerd-door-storage",
  storageCreation: "creating-doors",
  migrations: [{ version: 1, name: "001_grants", sql: "CREATE TABLE grants (id TEXT PRIMARY KEY)" }],
}) {
  readonly born = crypto.randomUUID()

  provision(): Promise<string> {
    return this.runDoor("provision", [], (within) =>
      this.runWithTenantCtx(
        within(this.db.transactSync((tx) => tx.exec("INSERT INTO grants (id) VALUES ('a')"))).pipe(Effect.as("provisioned")),
      ), { creates: true })
  }

  read(): Promise<number | "not_found"> {
    return this.runDoor("read", [], (within) =>
      this.runWithTenantCtx(
        within(this.db.transactSync((tx) => tx.query("SELECT id FROM grants"))).pipe(Effect.map((rows) => rows.length)),
      ), { uninitialized: () => "not_found" as const })
  }

  undeclared(): Promise<string> {
    return this.runDoor("undeclared", [], (within) =>
      this.runWithTenantCtx(
        within(this.db.transactSync((tx) => tx.query("SELECT id FROM grants"))).pipe(
          Effect.match({ onSuccess: () => "ran", onFailure: () => "refused" }),
        ),
      ))
  }

  /** Answers the RPC promise itself, which is a thenable but no `Promise` instance on workerd. */
  protected override afterPurge() {
    return this.env.LEDGER.getByName("ledger").note(this.observe().tables)
  }

  observe() {
    return { born: this.born, tables: this.ctx.storage.sql.exec("SELECT name FROM sqlite_master").toArray().length }
  }
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const org = env.ORG.getByName("org:01ARZ3NDEKTSV4RRFFQ69G5FAV")
    switch (new URL(request.url).pathname) {
      case "/provision":
        return Response.json(await org.provision())
      case "/read":
        return Response.json(await org.read())
      case "/undeclared":
        return Response.json(await org.undeclared())
      case "/purge":
        await org.purgeStorage()
        return Response.json(null)
      case "/noted":
        return Response.json(await env.LEDGER.getByName("ledger").noted())
      default:
        return Response.json(await org.observe())
    }
  },
} satisfies ExportedHandler<Env>
