import * as Effect from "effect/Effect"
import * as Redacted from "effect/Redacted"
import * as Schema from "effect/Schema"
import { Hera, type HeraAgentUpstream } from "../../../src/server/agent/index.js"
import { HeraAgentTest } from "../../../src/testing/agent/index.js"

interface Env {
  readonly CAPABLE: DurableObjectNamespace<CapableAgent>
  readonly PLAIN: DurableObjectNamespace<PlainAgent>
}

const { toolCall, text } = HeraAgentTest
const Order = Schema.Struct({ order: Schema.String })
const egress = () => ({ accountId: "acct_fixture", gateway: "gw-fixture", apiKey: Redacted.make("fixture-key") })

const SCRIPTS: Record<string, ReadonlyArray<Parameters<typeof HeraAgentTest.script>[0][number]>> = {
  pay: [toolCall("pay", { order: "o-1" }), text("paid")],
  budget: [toolCall("lookup", { order: "a" }), toolCall("lookup", { order: "b" }), toolCall("lookup", { order: "c" }, { delayMs: 1_500 }), text("done")],
  refund: [toolCall("refund", { order: "o-1" }), text("done")],
  chunks: [toolCall("lookup", { order: "a" }), text("done", { delayMs: 1_000 }), text("again")],
}

const setting = (sql: SqlStorage, key: string) => sql.exec("SELECT v FROM cfg WHERE k = ?", key).toArray()[0]?.v

/** An agent whose every durable feature is observable from its own SQLite. */
export class CapableAgent extends Hera.agent<Env>({
  service: "workerd-capable",
  agent: "capable",
  instructions: "You are a terse test agent.",
  tools: (host) => {
    const sql = host.ctx.storage.sql
    const ran = (tool: string, phase: string, callId: string, operationId: string | undefined) =>
      sql.exec("INSERT INTO ran VALUES (?, ?, ?, ?)", tool, phase, callId, operationId ?? null)
    return [
      Hera.agentTool({
        name: "pay",
        description: "Pay an order. Not idempotent.",
        input: Order,
        execute: (_input, { callId, operationId }) =>
          Effect.promise(async () => {
            ran("pay", "execute", callId, operationId)
            await new Promise((resolve) => setTimeout(resolve, 30_000))
            return "paid"
          }),
        recover: ({ order }, { callId, operationId }) =>
          Effect.promise(async () => {
            ran("pay", "recover", callId, operationId)
            // The first recover waits for the next eviction, so the test's second eviction cannot land after it finished.
            const first = Number(sql.exec("SELECT count(*) AS n FROM ran WHERE tool = 'pay' AND phase = 'recover'").toArray()[0]?.n) === 1
            await new Promise((resolve) => setTimeout(resolve, first ? 30_000 : 0))
            return `payment for ${order} had landed`
          }),
      }),
      // A "deploy" that drops the refund tool, or every plan, takes effect at the next open.
      ...["lookup", "refund"].filter((name) => name !== setting(sql, "dropTool")).map((name) =>
        Hera.agentTool({
          name,
          description: `The ${name} tool.`,
          input: Order,
          execute: (_input, { callId, operationId }) => Effect.sync(() => (ran(name, "execute", callId, operationId), `${name} ok`)),
        })
      ),
    ]
  },
  capabilities: (host) => {
    const sql = host.ctx.storage.sql
    if (setting(sql, "dropPlans") !== undefined) return []
    return [
      { name: "base", context: { policy: "Refund nobody.", tone: "Be curt." } },
      {
        name: "clock",
        context: {
          tone: null,
          stamp: ({ operationId }) =>
            Effect.sync(() => {
              sql.exec("INSERT INTO ran VALUES ('stamp', 'render', '', ?)", operationId ?? null)
              if (operationId === "op-silent") return null
              return `render ${Number(sql.exec("SELECT count(*) AS n FROM ran WHERE tool = 'stamp'").toArray()[0]?.n)}`
            }),
        },
      },
      {
        name: "budget",
        plan: ({ counted }) =>
          Effect.sync(() =>
            counted < Number(setting(sql, "limit") ?? 10)
              ? { position: "ready", counted: true }
              : { position: "blocked", reason: "the run's budget is spent" }
          ),
      },
      {
        name: "approval",
        plan: ({ tool }) =>
          Effect.succeed(tool === "refund" ? { position: "waiting", reason: "a refund needs a person" } : { position: "ready", counted: false }),
      },
    ]
  },
  egress,
}) {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env)
    ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS ran (tool TEXT, phase TEXT, call_id TEXT, operation_id TEXT)")
    ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS cfg (k TEXT PRIMARY KEY, v TEXT)")
    ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS prompts (sections TEXT)")
  }

  protected override createEgressUpstream(): HeraAgentUpstream {
    const { sql } = this.ctx.storage
    const script = HeraAgentTest.script(SCRIPTS[String(sql.exec("SELECT v FROM cfg WHERE k = 'script'").toArray()[0]?.v)] ?? [])
    // What each request's system messages carry, in transcript order.
    const seen = (context: Parameters<HeraAgentUpstream["stream"]>[1]) =>
      sql.exec("INSERT INTO prompts VALUES (?)", JSON.stringify(context.messages.flatMap((m) => (m.role === "system" ? [m.sections ?? {}] : []))))
    return {
      stream: (model, context, options) => (seen(context), script.stream(model, context, options)),
      streamSimple: (model, context, options) => (seen(context), script.streamSimple(model, context, options)),
    }
  }

  set(key: string, value: string): void {
    this.ctx.storage.sql.exec("INSERT OR REPLACE INTO cfg VALUES (?, ?)", key, value)
  }

  evict(): void {
    this.ctx.abort("forced eviction")
  }

  async observe() {
    const { sql } = this.ctx.storage
    const pi = await this.pi()
    return {
      pending: (await pi.pending()).length,
      ran: sql.exec("SELECT tool, phase, call_id AS callId, operation_id AS operationId FROM ran ORDER BY rowid").toArray(),
      results: (await pi.messages())
        .flatMap((e) => e.model ?? [])
        .flatMap((m) =>
          m.role === "toolResult"
            ? [{ id: m.toolCallId, isError: m.isError, text: m.content.map((c) => (c.type === "text" ? c.text : "")).join("") }]
            : []
        ),
      prompts: sql.exec("SELECT sections FROM prompts ORDER BY rowid").toArray().map((r) => JSON.parse(String(r.sections)) as unknown),
      waiting: await this.waitingTools(),
    }
  }
}

/** The production upstream: pi-ai's Google adapter, whose `fetch` only workerd can refuse. */
export class PlainAgent extends Hera.agent<Env>({ service: "workerd-plain", agent: "plain", instructions: "Hi.", tools: () => [], fallback: null, egress }) {
  async ask() {
    const { status, text: answer } = await (await this.pi()).prompt("hello", { operationId: "op-real" })
    return { status, answer, meter: this.agentMeter.rows() }
  }
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const query = new URL(request.url).searchParams
    const arg = (name: string) => query.get(name) ?? ""
    if (arg("op") === "ask") return Response.json(await env.PLAIN.getByName(arg("name")).ask())
    const stub = env.CAPABLE.getByName(arg("name"))
    switch (arg("op")) {
      case "start":
        await stub.set("script", arg("script"))
        return Response.json(await stub.submit({ operationId: arg("operation"), prompt: "go" }))
      case "set":
        await stub.set(arg("key"), arg("value"))
        return Response.json({ ok: true })
      case "evict":
        // The reset rejects the caller: that is the eviction.
        await Promise.resolve(stub.evict()).catch(() => undefined)
        return Response.json({ evicted: true })
      case "cancel":
        return Response.json(await stub.cancel({ operationId: arg("operation") }))
      case "decide":
        return Response.json(
          await stub.decideTool({ session: arg("session"), callId: arg("callId"), allowed: arg("allowed") === "true", reason: "over the limit" })
        )
      default:
        return Response.json(await stub.observe())
    }
  },
}
