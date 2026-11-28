import * as Effect from "effect/Effect"
import type { HeraSqlCostSample } from "../../../src/server/durable-object/index.js"
import { TenantDurableObject } from "../../../src/server/durable-object/index.js"

interface Env {
  readonly ORG: DurableObjectNamespace<Org>
}

const samples: Array<HeraSqlCostSample> = []
const lines: Array<string> = []

// A tenant DO whose `this.db` is metered on workerd's own cursor counts.
export class Org extends TenantDurableObject.configure<Env>({
  service: "workerd-sql-cost",
  migrations: [{ version: 1, name: "001_notes", sql: "CREATE TABLE notes (id INTEGER PRIMARY KEY, body TEXT)" }],
  sqlCost: { observe: (sample) => void samples.push(sample) },
  sink: (line) => void lines.push(line),
}) {
  scan(): { readonly samples: ReadonlyArray<HeraSqlCostSample>; readonly lines: ReadonlyArray<string> } {
    // hera-allow: raw-effect-run
    Effect.runSync(
      this.db.transactSync((tx) =>
        tx.exec(
          "WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 300) INSERT INTO notes (body) SELECT ? FROM n",
          [["sk", "live", "WORKERDPARAM"].join("_")]
        )
      )
    )
    samples.length = 0
    lines.length = 0
    // hera-allow: raw-effect-run
    Effect.runSync(this.db.query("SELECT COUNT(*) AS n FROM notes WHERE body LIKE '%jane@example.com%'"))
    return { samples: [...samples], lines: [...lines] }
  }
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const name = new URL(request.url).searchParams.get("name") ?? ""
    return Response.json(await env.ORG.getByName(name).scan())
  },
} satisfies ExportedHandler<Env>
