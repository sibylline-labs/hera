import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context"
import * as Effect from "effect/Effect"
import * as Redacted from "effect/Redacted"
import * as Schema from "effect/Schema"
import { Hera, type HeraAgentUpstream } from "../../../src/server/agent/index.js"
import { HeraAgentTest } from "../../../src/testing/agent/index.js"
import { HeraTest } from "../../../src/testing/sql-cost/index.js"

interface Env {
  readonly ORG: DurableObjectNamespace<AgentOrg>
  readonly CONTENT: DurableObjectNamespace<AgentOrgContent>
}

/** Per-object event logs that outlive an object reset (`ctx.abort`): the isolate keeps its module. */
const purgeEvents = new Map<string, string[]>()

const ensureTables = (sql: SqlStorage) => {
  sql.exec("CREATE TABLE IF NOT EXISTS tool_exec (call_id TEXT NOT NULL, at INTEGER NOT NULL)")
  sql.exec("CREATE TABLE IF NOT EXISTS side_effects (call_id TEXT PRIMARY KEY, at INTEGER NOT NULL)")
  sql.exec("CREATE TABLE IF NOT EXISTS tool_ops (session TEXT NOT NULL, call_id TEXT NOT NULL, operation_id TEXT)")
  sql.exec("CREATE TABLE IF NOT EXISTS fixture_cfg (k TEXT PRIMARY KEY, v TEXT NOT NULL)")
  sql.exec("CREATE TABLE IF NOT EXISTS evictions (at INTEGER NOT NULL)")
}

/** Long enough that only an eviction ends a held step. */
const HOLD_MS = 30_000

const evictionsSoFar = (sql: SqlStorage) => Number(sql.exec("SELECT count(*) AS n FROM evictions").toArray()[0]?.n)

/** Whether step `index` of a `held` run still waits for the eviction aimed at it: generation 1 for the first, the tool for the second, generation 2 for the third. */
const held = (sql: SqlStorage, index: 1 | 2 | 3) => {
  ensureTables(sql)
  return sql.exec("SELECT v FROM fixture_cfg WHERE k = 'script'").toArray()[0]?.v === "held" && evictionsSoFar(sql) < index
}

const Lookup = Schema.Struct({ key: Schema.String })

/** Every step is slow enough that an eviction lands inside it. */
const SCRIPTS: Record<string, ReadonlyArray<Parameters<typeof HeraAgentTest.script>[0][number]>> = {
  chaos: [HeraAgentTest.toolCall("lookup", { key: "alpha" }, { delayMs: 600 }), HeraAgentTest.text("alpha=v", { delayMs: 600 })],
  concurrent: [HeraAgentTest.toolCall("lookup", { key: "alpha" }, { delayMs: 300 }), HeraAgentTest.text("alpha=v", { delayMs: 300 })],
  coerced: [HeraAgentTest.toolCall("lookup", { key: 3 }), HeraAgentTest.text("refused")],
  plain: [HeraAgentTest.toolCall("lookup", { key: "alpha" }), HeraAgentTest.text("alpha=v")],
}

/** A minimal agent consumer: one replay-safe tool whose side effect is idempotent by `callId`. */
export class AgentOrg extends Hera.agent<Env>({
  service: "workerd-agent",
  agent: "fixture",
  instructions: "You are a terse test agent.",
  tools: (host) => [
    Hera.agentTool({
      name: "lookup",
      description: "Look up the value stored under a key.",
      input: Lookup,
      execute: ({ key }, { callId, session, operationId }) =>
        Effect.promise(async () => {
          const sql = host.ctx.storage.sql
          ensureTables(sql)
          sql.exec("INSERT INTO tool_ops VALUES (?, ?, ?)", session, callId, operationId ?? null)
          sql.exec("INSERT INTO tool_exec VALUES (?, ?)", callId, Date.now())
          await new Promise((resolve) => setTimeout(resolve, held(sql, 2) ? HOLD_MS : 600))
          sql.exec("INSERT OR IGNORE INTO side_effects VALUES (?, ?)", callId, Date.now())
          return `${key}=v`
        }),
    }),
  ],
  egress: () => ({ accountId: "acct_fixture", gateway: "gw-fixture", apiKey: Redacted.make("fixture-key") }),
  telemetry: () => ({
    environment: "workerd-test",
    sink: { baseUrl: "https://otlp.test", token: Redacted.make("fixture-token") },
  }),
}) {
  protected override createEgressUpstream(): HeraAgentUpstream {
    ensureTables(this.ctx.storage.sql)
    const mode = this.ctx.storage.sql.exec("SELECT v FROM fixture_cfg WHERE k = 'script'").toArray()[0]?.v
    if (mode === "held") {
      const sql = this.ctx.storage.sql
      return HeraAgentTest.script([
        HeraAgentTest.toolCall("lookup", { key: "alpha" }, { delayMs: held(sql, 1) ? HOLD_MS : 0 }),
        HeraAgentTest.text("alpha=v", { delayMs: held(sql, 3) ? HOLD_MS : 0 }),
      ])
    }
    return HeraAgentTest.script(SCRIPTS[String(mode ?? "chaos")] ?? [])
  }

  override async dispose(): Promise<void> {
    purgeEvents.get(this.orgId)?.push("dispose")
    await super.dispose()
  }

  async start(script: string, operationId: string) {
    ensureTables(this.ctx.storage.sql)
    this.ctx.storage.sql.exec("INSERT OR REPLACE INTO fixture_cfg VALUES ('script', ?)", script)
    const run = this.agentTelemetry?.startRun()
    return this.submit({ operationId, prompt: "Call lookup with key alpha, then reply with the value.", run })
  }

  /** Ends the run from what Pi stored for it: nothing of the start is held in memory. */
  async endRun(session: string, operationId: string) {
    const run = this.runTraceCarrier(session, operationId)
    this.agentTelemetry?.invokeAgent({
      agent: "fixture", conversationId: session, attributes: { "test.operation": operationId }, startMs: 1, endMs: 2, run,
    })
    await this.agentTelemetry?.flush()
    return run ?? null
  }

  /** Two conversations on one host, one operation each, submitted together. */
  async startTwo(operationA: string, operationB: string) {
    ensureTables(this.ctx.storage.sql)
    this.ctx.storage.sql.exec("INSERT OR REPLACE INTO fixture_cfg VALUES ('script', 'concurrent')")
    const root = await this.pi()
    const second = await (await root.pi()).createConversation(
      { ownership: { kind: "ownerless" }, agent: { model: { provider: "google", modelId: "gemma-4-26b-a4b-it" } } },
      BACKGROUND_CONTEXT
    )
    const prompt = "Call lookup with key alpha, then reply with the value."
    const sessionB = String(second.id)
    const [a, b] = await Promise.all([
      this.submit({ operationId: operationA, prompt, run: this.agentTelemetry?.startRun() }),
      this.submit({ operationId: operationB, prompt, session: sessionB, run: this.agentTelemetry?.startRun() }),
    ])
    return { a, b }
  }

  readonly incarnation = crypto.randomUUID().slice(0, 8)

  async evict(): Promise<void> {
    ensureTables(this.ctx.storage.sql)
    this.ctx.storage.sql.exec("INSERT INTO evictions VALUES (?)", Date.now())
    // The row must be durable before the reset, or the next incarnation holds again.
    await this.ctx.storage.sync()
    this.ctx.abort("forced eviction")
  }

  async flush(): Promise<void> {
    await this.agentTelemetry?.flush()
  }

  async purge(): Promise<void> {
    const events: string[] = []
    purgeEvents.set(this.orgId, events)
    const storage = this.ctx.storage
    const deleteAll = storage.deleteAll.bind(storage)
    storage.deleteAll = async (options) => {
      events.push("deleteAll")
      return deleteAll(options)
    }
    const abort = this.ctx.abort.bind(this.ctx)
    this.ctx.abort = (reason) => {
      events.push("abort")
      abort(reason)
    }
    await this.purgeStorage()
    await this.purgeStorage()
  }

  async observe() {
    const sql = this.ctx.storage.sql
    const tables = sql.exec("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").toArray().map((r) => String(r.name))
    const has = (t: string) => tables.includes(t)
    const pi = has("tool_exec") ? await this.pi() : undefined
    return {
      tables,
      pending: pi === undefined ? [] : (await pi.pending()).map((p) => p.status),
      toolExec: has("tool_exec") ? sql.exec("SELECT call_id, count(*) AS n FROM tool_exec GROUP BY call_id").toArray() : [],
      sideEffects: has("side_effects") ? sql.exec("SELECT call_id FROM side_effects").toArray().map((r) => String(r.call_id)) : [],
      toolResults: pi !== undefined
        ? (await pi.messages())
            .flatMap((e) => e.model ?? [])
            .filter((m) => m.role === "toolResult")
            .map((m) => ({ id: m.toolCallId, isError: m.isError }))
        : [],
      taskTraceIds: has("pi_tasks")
        ? sql
            .exec("SELECT record FROM pi_tasks ORDER BY id")
            .toArray()
            .map((r) => (JSON.parse(String(r.record)) as { trace?: { traceparent?: string } }).trace?.traceparent?.split("-")[1] ?? "none")
        : [],
      meter: this.agentMeter.rows().map((r) => r.logId),
      meterOperations: this.agentMeter.rows().map((r) => r.operationId ?? null),
      toolOps: has("tool_ops")
        ? sql.exec("SELECT session, call_id, operation_id FROM tool_ops ORDER BY session").toArray().map((r) => ({
            session: String(r.session),
            callId: String(r.call_id),
            operationId: r.operation_id === null ? null : String(r.operation_id),
          }))
        : [],
      purgeEvents: purgeEvents.get(this.orgId) ?? [],
      incarnation: this.incarnation,
      alarm: await this.ctx.storage.getAlarm(),
    }
  }
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url)
    if (url.searchParams.get("ns") === "content") {
      const content = env.CONTENT.getByName(url.searchParams.get("name") ?? "")
      switch (url.searchParams.get("op")) {
        case "start":
          return Response.json(await content.start(url.searchParams.get("operation") ?? "op-1"))
        case "carrier":
          return Response.json(await content.carrier(url.searchParams.get("session") ?? ""))
        case "sqlShapes":
          return Response.json(await content.sqlShapes())
        case "carrierBehind":
          return Response.json(await content.carrierBehind(url.searchParams.get("session") ?? "", Number(url.searchParams.get("count"))))
        default:
          return Response.json(await content.observe())
      }
    }
    const stub = env.ORG.getByName(url.searchParams.get("name") ?? "")
    switch (url.searchParams.get("op")) {
      case "start":
        return Response.json(await stub.start(url.searchParams.get("script") ?? "chaos", url.searchParams.get("operation") ?? "op-1"))
      case "startTwo":
        return Response.json(await stub.startTwo(url.searchParams.get("a") ?? "op-a", url.searchParams.get("b") ?? "op-b"))
      case "endRun":
        return Response.json(await stub.endRun(url.searchParams.get("session") ?? "", url.searchParams.get("operation") ?? ""))
      case "evict":
        try {
          await stub.evict()
        } catch {
          // The reset rejects the caller: that is the eviction.
        }
        return Response.json({ evicted: true })
      case "purge":
        await stub.purge()
        return Response.json({ ok: true })
      case "flush":
        await stub.flush()
        return Response.json({ ok: true })
      default:
        return Response.json(await stub.observe())
    }
  },
} satisfies ExportedHandler<Env>

/** Every SQL cost sample the content object makes. */
const cost = HeraTest.sqlCost()

/** The same agent with `contentExport: true`: its spans carry GenAI content. */
export class AgentOrgContent extends Hera.agent<Env>({
  service: "workerd-agent-content",
  agent: "fixture",
  instructions: "You are a terse test agent.",
  tools: () => [
    Hera.agentTool({
      name: "lookup",
      description: "Look up the value stored under a key.",
      input: Lookup,
      execute: ({ key }) => Effect.succeed(`${key}=v`),
    }),
  ],
  egress: () => ({ accountId: "acct_fixture", gateway: "gw-fixture", apiKey: Redacted.make("fixture-key") }),
  telemetry: () => ({
    environment: "workerd-test",
    sink: { baseUrl: "https://otlp.test", token: Redacted.make("fixture-token") },
    contentExport: true,
  }),
  durableObject: { sqlCost: cost.options },
}) {
  protected override createEgressUpstream(): HeraAgentUpstream {
    return HeraAgentTest.script(SCRIPTS["plain"] ?? [])
  }

  async start(operationId: string) {
    cost.reset()
    return this.submit({ operationId, prompt: "Call lookup with key alpha, then reply with the value." })
  }

  async observe() {
    const pi = await this.pi()
    return { pending: (await pi.pending()).map((p) => p.status) }
  }

  carrier(session: string) {
    return this.runTraceCarrier(session) ?? null
  }

  /** Every statement sampled so far, by the SQL shape the meter reports. */
  sqlShapes(): ReadonlyArray<string> {
    return cost.statements().map((sample) => sample.sqlShape)
  }

  /** Puts `count` newer tasks of another conversation in Pi's own table, then looks `session` up. */
  carrierBehind(session: string, count: number) {
    this.ctx.storage.sql.exec(
      `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?)
       INSERT INTO pi_tasks (id, conversation_id, kind, status, abort_requested, background, record)
       SELECT 1000000 + i, 999999, 'pi.generation', 'terminal', 0, 0, json_object('id', 1000000 + i, 'conversationId', 999999) FROM n`,
      count
    )
    cost.reset()
    const carrier = this.runTraceCarrier(session) ?? null
    return { carrier, lookup: cost.statements().filter((sample) => sample.sqlShape.includes("FROM pi_tasks")) }
  }
}
