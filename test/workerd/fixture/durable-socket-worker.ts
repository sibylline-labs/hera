import * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"
import { HeraDurableSocket, TenantDurableObject } from "../../../src/server/durable-object/index.js"

interface Env {
  readonly ORG: DurableObjectNamespace<LiveOrg>
}

const closes: Array<{ readonly member: string; readonly orphanedTags: ReadonlyArray<string> }> = []

/** A hibernating host of the kind the helper serves: one seat per member, a feed that can be resumed. */
export class LiveOrg extends TenantDurableObject.configure<Env>({ service: "workerd-durable-socket" }) {
  readonly born = Date.now()
  private readonly live = HeraDurableSocket.make({
    ctx: this.ctx,
    attachment: Schema.Struct({ member: Schema.String, since: Schema.Date }),
    autoResponse: { request: "ping", response: "pong" },
    replay: { db: this.db, maxEvents: 2 },
    inbound: {
      who: {
        schema: Schema.Struct({ type: Schema.Literal("who") }),
        handle: (_frame, { ws, attachment }, live) =>
          live.send(ws, { type: "you", member: attachment.member, dated: attachment.since instanceof Date, born: this.born }),
      },
    },
  })

  override fetch(request: Request): Promise<Response> {
    const url = new URL(request.url)
    const member = url.searchParams.get("member") ?? ""
    const cursor = url.searchParams.get("cursor")
    return this.runDoor("live.connect", [], (within) => {
      const { 0: client, 1: server } = new WebSocketPair()
      const accepted = this.live.accept(server, {
        attachment: { member, since: new Date() },
        replaceTag: `member:${member}`,
        resumeFrom: cursor === null ? undefined : Number(cursor),
      })
      return this.runWithTenantCtx(within(Effect.as(accepted, new Response(null, { status: 101, webSocket: client }))))
    })
  }

  override webSocketMessage(ws: WebSocket, data: string | ArrayBuffer): Promise<void> {
    return this.runDoor("live.message", [], (within) => this.runWithTenantCtx(within(this.live.onMessage(ws, data))))
  }

  override webSocketClose(ws: WebSocket, code: number): Promise<void> {
    return this.runDoor("live.close", [], async (within) => {
      const { attachment, orphanedTags } = await this.runWithTenantCtx(within(this.live.onClose(ws, code)))
      closes.push({ member: attachment._tag === "Some" ? attachment.value.member : "?", orphanedTags })
    })
  }

  protected override beforePurge() {
    return this.live.closeAll()
  }

  publish(n: number) {
    return this.runWithTenantCtx(this.live.publish({ n }))
  }

  observe() {
    const tables = this.ctx.storage.sql.exec("SELECT name FROM sqlite_master WHERE name LIKE '_hera%'").toArray()
    return { closes, tables: tables.map((row) => row["name"]), edge: this.ctx.getWebSocketAutoResponse()?.request ?? null }
  }
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url)
    const org = env.ORG.getByName("org:01ARZ3NDEKTSV4RRFFQ69G5FAV")
    if (url.pathname === "/ws") return org.fetch(request)
    if (url.pathname === "/publish") return Response.json(await org.publish(Number(url.searchParams.get("n"))))
    if (url.pathname === "/purge") await org.purgeStorage()
    return Response.json(url.pathname === "/observe" ? await org.observe() : null)
  },
} satisfies ExportedHandler<Env>
