import { createAssistantMessageEventStream } from "@earendil-works/pi-ai/utils/event-stream"
import * as Effect from "effect/Effect"
import * as Redacted from "effect/Redacted"
import * as Schema from "effect/Schema"
import { HeraConfig } from "../../../src/core/config/index.js"
import { Hera, type HeraAgentUpstream } from "../../../src/server/agent/index.js"
import { HeraAgentTest } from "../../../src/testing/agent/index.js"

interface Env {
  readonly DIAL: DurableObjectNamespace<DialAgent>
}

/** Each run is a tool call, then a reply. */
const RUN = [HeraAgentTest.toolCall("lookup", { key: "alpha" }), HeraAgentTest.text("alpha=v")]

/** An agent whose model is dialled, with no dial code of its own: it names only the reader. */
export class DialAgent extends Hera.agent<Env>({
  service: "workerd-dial-agent",
  agent: "fixture.dial@3",
  instructions: "You are a terse test agent.",
  tools: () => [
    Hera.agentTool({
      name: "lookup",
      description: "Look up the value stored under a key.",
      input: Schema.Struct({ key: Schema.String }),
      execute: ({ key }) => Effect.succeed(`${key}=v`),
    }),
  ],
  model: { tier: "flash", effort: "medium" },
  variables: () => HeraConfig.managedVariables({ token: Redacted.make("fixture-read-key"), base: "https://logfire.test", ttlMs: 1 }),
  egress: () => ({ accountId: "acct_fixture", gateway: "gw-fixture", apiKey: Redacted.make("fixture-key") }),
}) {
  readonly incarnation = crypto.randomUUID().slice(0, 8)

  protected override createEgressUpstream(): HeraAgentUpstream {
    const inner = HeraAgentTest.script(Array.from({ length: 6 }, () => RUN).flat())
    const sql = this.ctx.storage.sql
    sql.exec("CREATE TABLE IF NOT EXISTS sent (n INTEGER PRIMARY KEY, request TEXT NOT NULL)")
    return {
      stream: inner.stream,
      streamSimple: (model, context, options) => {
        sql.exec("INSERT INTO sent (request) VALUES (?)", `${model.id}@${options?.reasoning ?? "off"}`)
        // The test process answers when it lets this request through, so it decides how long a run stays open.
        const turn = context.messages.filter((m) => m.role === "assistant").length
        const stream = createAssistantMessageEventStream()
        void (async () => {
          await fetch(`http://gate.test/?request=${model.id}:${turn}`)
          const reply = inner.streamSimple(model, context, options)
          for await (const event of reply) stream.push(event)
          stream.end(await reply.result())
        })()
        return stream
      },
    }
  }

  start(operationId: string) {
    return this.submit({ operationId, prompt: "Call lookup with key alpha, then reply with the value." })
  }

  evict(): void {
    this.ctx.abort("forced eviction")
  }

  async observe() {
    const pi = await this.pi()
    return {
      incarnation: this.incarnation,
      pending: (await pi.pending()).map((p) => p.operationId),
      sent: this.ctx.storage.sql.exec("SELECT request FROM sent ORDER BY n").toArray().map((r) => String(r.request)),
      meter: this.agentMeter.rows().map((r) => `${r.operationId}:${r.model}`),
    }
  }
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url)
    const stub = env.DIAL.getByName(url.searchParams.get("name") ?? "")
    switch (url.searchParams.get("op")) {
      case "start":
        return Response.json(await stub.start(url.searchParams.get("operation") ?? "op"))
      case "evict":
        try {
          await stub.evict()
        } catch {
          // The reset rejects the caller: that is the eviction.
        }
        return Response.json({ evicted: true })
      default:
        return Response.json(await stub.observe())
    }
  },
} satisfies ExportedHandler<Env>
