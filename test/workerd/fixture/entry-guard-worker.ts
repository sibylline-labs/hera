import { WorkerEntrypoint } from "cloudflare:workers"
import * as Redacted from "effect/Redacted"
import { entry } from "../../../src/server/worker/index.js"
import { Hera } from "../../../src/server/agent/index.js"
import { TenantDurableObject } from "../../../src/server/durable-object/index.js"

interface Env {
  readonly ORG: DurableObjectNamespace<ThrowingOrg>
  readonly AGENT: DurableObjectNamespace<ThrowingAgent>
  readonly RAW: Service<typeof RawEntrypoint>
}

// Assembled at run time so the source holds no secret-shaped literal.
const SECRET = ["ghp", "aB3dE5fG7hJ9kL1mN2pQ4rS6tU8vW0xYz123"].join("_")

/** Every platform entry it defines throws text that holds a credential, each under its own class name. */
export class ThrowingOrg extends TenantDurableObject.configure<Env>({ service: "entry-guard" }) {
  override async fetch(request: Request): Promise<Response> {
    if (request.headers.get("upgrade") !== "websocket") throw new TypeError(`fetch ${SECRET}`)
    const { 0: client, 1: server } = new WebSocketPair()
    this.ctx.acceptWebSocket(server)
    return new Response(null, { status: 101, webSocket: client })
  }

  override webSocketMessage(): void {
    throw new RangeError(`message ${SECRET}`)
  }

  override async webSocketClose(): Promise<void> {
    throw new ReferenceError(`close ${SECRET}`)
  }

  override async alarm(): Promise<void> {
    await super.alarm()
    throw new SyntaxError(`alarm ${SECRET}`)
  }

  arm(): Promise<void> {
    return this.ctx.storage.setAlarm(Date.now())
  }
}

/** An agent host whose Lifecycle cannot start, so `Lifecycle.alarm` itself rejects with raw text. */
export class ThrowingAgent extends Hera.agent<Env>({
  service: "entry-guard-agent",
  agent: "fixture",
  instructions: "You are a terse test agent.",
  tools: () => [],
  egress: () => ({ accountId: "acct_fixture", gateway: "gw-fixture", apiKey: Redacted.make("fixture-key") }),
}) {
  onStart(): void {
    throw new EvalError(`onStart ${SECRET}`)
  }

  arm(): Promise<void> {
    return this.ctx.storage.setAlarm(Date.now())
  }
}

export class RawEntrypoint extends WorkerEntrypoint<Env> {
  apply(): Promise<string> {
    return entry({ service: "entry-guard", entrypoint: "rpc.apply" }, async () => {
      throw new URIError(`method ${SECRET}`)
    })
  }
}

const NAME = "org:01ARZ3NDEKTSV4RRFFQ69G5FAV"

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    switch (new URL(request.url).pathname) {
      case "/alarm":
        return Response.json(await env.ORG.getByName(NAME).arm())
      case "/agent-alarm":
        return Response.json(await env.AGENT.getByName(NAME).arm())
      case "/method":
        return Response.json({ rejected: await env.RAW.apply().catch((error: unknown) => String(error)) })
      default:
        return env.ORG.getByName(NAME).fetch(request)
    }
  },
} satisfies ExportedHandler<Env>
