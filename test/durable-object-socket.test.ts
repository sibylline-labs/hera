import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import * as Schema from "effect/Schema"
import { describe, expect, expectTypeOf, it } from "vitest"
import { Hera, HeraDurableSocket, type HeraSocketClosed } from "../src/index"
import type { LogEntry } from "../src/core/logger/index"
import { HeraTest, makeTestDurableObjectState, makeTestSocketPair } from "../src/testing/durable-object/index"

const Viewer = Schema.Struct({ member: Schema.String, since: Schema.Date })
const viewer = (member: string) => ({ member, since: new Date(1_800_000_000_000) })
const Rename = Schema.Struct({ type: Schema.Literal("rename"), to: Schema.String, at: Schema.Date })
const Boom = Schema.Struct({ type: Schema.Literal("boom"), how: Schema.Literals(["fail", "die"]) })

/** Text no refusal may repeat. */
const MARKER = "zz-client-text-zz"

const world = (options: { refusal?: "reply" | "close"; logs?: Array<LogEntry> } = {}) => {
  const harness = makeTestDurableObjectState()
  const seen: Array<unknown> = []
  const closes: Array<HeraSocketClosed<typeof Viewer.Type>> = []
  class LiveDO extends Hera.TenantDurableObject.configure({
    service: "live",
    sink: (_line, entry) => void options.logs?.push(entry),
  }) {
    readonly live = HeraDurableSocket.make({
      ctx: this.ctx,
      attachment: Viewer,
      maxFrameBytes: 200,
      refusal: options.refusal,
      autoResponse: { request: "ping", response: "pong" },
      inbound: {
        rename: {
          schema: Rename,
          handle: (frame, { attachment }) => {
            expectTypeOf(frame).toEqualTypeOf<typeof Rename.Type>()
            return Effect.sync(() => void seen.push([attachment.member, frame.to, frame.at.getTime()]))
          },
        },
        boom: {
          schema: Boom,
          handle: ({ how }) => (how === "die" ? Effect.die(new TypeError(MARKER)) : Effect.fail({ _tag: "Refused", MARKER })),
        },
      },
    })
    override webSocketMessage(ws: WebSocket, data: string | ArrayBuffer): Promise<void> {
      return this.runWithTenantCtx(this.live.onMessage(ws, data))
    }
    override async webSocketClose(ws: WebSocket, code: number): Promise<void> {
      closes.push(await this.runWithTenantCtx(this.live.onClose(ws, code)))
    }
    override async webSocketError(ws: WebSocket, error: unknown): Promise<void> {
      closes.push(await this.runWithTenantCtx(this.live.onError(ws, error)))
    }
    protected override beforePurge() {
      return this.live.closeAll()
    }
  }
  const wake = () => {
    const instance = new LiveDO(harness.state, {})
    harness.sockets.bind(instance)
    return instance
  }
  const join = async (object: LiveDO, member: string, accepting: { tags?: ReadonlyArray<string>; replaceTag?: string } = {}) => {
    const { client, server } = makeTestSocketPair()
    const accepted = await Effect.runPromise(object.live.accept(server, { attachment: viewer(member), ...accepting }))
    return { client, server, accepted }
  }
  const tables = () => harness.sqliteDb.prepare("SELECT name FROM sqlite_master").all()
  return { harness, seen, closes, wake, join, tables }
}

describe("HeraDurableSocket.accept", () => {
  // admits: integration: an attachment that loses its type on the way through storage, or a connect that creates tables or arms an alarm; both are platform state
  it("carries a typed attachment through a wake, answers a ping at the edge, and stores nothing", async () => {
    const { harness, seen, wake, join, tables } = world()
    const { client, server } = await join(wake(), "ada", { tags: ["m:ada"] })
    const woken = wake()
    expect(await Effect.runPromise(woken.live.readAttachment(server))).toEqual(Option.some(viewer("ada")))
    await Effect.runPromise(woken.live.writeAttachment(server, viewer("ida")))
    await client.send(JSON.stringify({ type: "rename", to: "x", at: "2027-01-15T08:00:00.000Z" }))
    expect(seen).toEqual([["ida", "x", 1_800_000_000_000]])
    await client.send("ping")
    expect(client.received).toEqual(["pong"])
    expect(tables()).toEqual([])
    expect(harness.setAlarmCalls).toEqual([])
  })

  // admits: integration: the late close of a replaced socket releasing what its replacement holds; the platform still lists both
  it("replaces the socket under a tag, whose late close orphans only the tags it held alone", async () => {
    const { harness, closes, wake, join } = world()
    const object = wake()
    const old = await join(object, "ada", { replaceTag: "seat:1", tags: ["old"] })
    const other = await join(object, "bob", { replaceTag: "seat:2" })
    const next = await join(object, "ada", { replaceTag: "seat:1" })
    expect(next.accepted).toEqual({ replaced: 1 })
    expect(old.client.closed).toEqual({ code: 1000, reason: "replaced" })
    expect(other.client.closed).toBeNull()

    await harness.sockets.settle()
    expect(closes).toEqual([{ attachment: Option.some(viewer("ada")), orphanedTags: ["old"] }])
    await next.client.close(4001, MARKER)
    expect(closes[1]?.orphanedTags).toEqual(["seat:1"])
    expect(next.client.closed).toEqual({ code: 4001, reason: "" })
  })

  // admits: integration: a refused accept that already closed the socket it was to replace, or an error that quotes a tag
  it.each([
    ["eleven tags", { tags: Array.from({ length: 11 }, (_, i) => `t${i}`) }],
    ["a tag too long", { tags: [MARKER.repeat(20)] }],
    ["an attachment over the platform's cap", { attachment: viewer("a".repeat(17_000)) }],
  ])("refuses %s and leaves the old socket open", async (_label, accepting) => {
    const { wake, join } = world()
    const object = wake()
    const old = await join(object, "ada", { replaceTag: "seat" })
    const { server } = makeTestSocketPair()
    const error = await Effect.runPromise(
      Effect.flip(object.live.accept(server, { attachment: viewer("ada"), replaceTag: "seat", ...accepting }))
    )
    expect(error._tag).toBe("HeraDurableSocketError")
    expect(JSON.stringify(error)).not.toContain(MARKER)
    expect(old.client.closed).toBeNull()
    expect((await Effect.runPromise(object.live.connections())).length).toBe(1)
  })
})

describe("HeraDurableSocket.onMessage", () => {
  const over = JSON.stringify({ type: "rename", to: "é".repeat(90), at: "2027-01-15T08:00:00.000Z" })
  const refused = [
    ["text that is not JSON", `{${MARKER}`, "not_json"],
    ["a kind nobody declared", JSON.stringify({ type: MARKER }), "unlisted"],
    ["an inherited name", JSON.stringify({ type: "constructor", to: MARKER }), "unlisted"],
    ["no kind", JSON.stringify([MARKER]), "unlisted"],
    ["a field of the wrong type", JSON.stringify({ type: "rename", to: 1, at: MARKER }), "malformed"],
    ["a key the schema does not declare", JSON.stringify({ type: "rename", to: "x", at: "2027-01-15T08:00:00.000Z", [MARKER]: 1 }), "malformed"],
  ] as const

  // admits: algorithmic: which check refuses a frame, and client text carried into the reply, the log or the close
  it.each(refused)("refuses %s without repeating it", async (_label, text, reason) => {
    for (const refusal of ["reply", "close"] as const) {
      const logs: Array<LogEntry> = []
      const { seen, wake, join } = world({ refusal, logs })
      const { client } = await join(wake(), "ada")
      await client.send(text)
      expect(client.frames()).toEqual(refusal === "reply" ? [{ type: "error", code: "bad_frame", reason }] : [])
      expect(client.closed).toEqual(refusal === "reply" ? null : { code: 1008, reason: "bad frame" })
      expect(logs.map(({ event, reason: why }) => [event, why])).toEqual([["hera.socket.frame_refused", reason]])
      expect(JSON.stringify([logs, client.received, client.closed])).not.toContain(MARKER)
      expect(seen).toEqual([])
    }
  })

  // admits: algorithmic: the cap counted in characters instead of bytes, or a binary frame read as text
  it.each([
    ["a frame over the cap in bytes only", over, 1009],
    ["a binary frame", new TextEncoder().encode("{}").buffer as ArrayBuffer, 1003],
  ])("closes the socket on %s", async (_label, data, code) => {
    const { seen, wake, join } = world()
    const { client } = await join(wake(), "ada")
    await client.send(data)
    expect(client.closed?.code).toBe(code)
    expect(client.received).toEqual([])
    expect(seen).toEqual([])
  })

  // admits: integration: a handler's error escaping to the runtime with its text, or a socket left open behind it
  it.each([["fail", "Refused"], ["die", "TypeError"]])("ends the socket when its handler %ss", async (how, defect_name) => {
    const logs: Array<LogEntry> = []
    const { wake, join } = world({ logs })
    const { client } = await join(wake(), "ada")
    await client.send(JSON.stringify({ type: "boom", how }))
    expect(client.closed).toEqual({ code: 1011, reason: "internal error" })
    expect(logs).toMatchObject([{ level: "error", event: "hera.socket.handler_failed", frame: "boom", defect_name }])
    expect(JSON.stringify(logs)).not.toContain(MARKER)
  })

  // admits: integration: a revoked client's frame, sent before it learned of the close, still being served
  it("ignores a frame that arrives after the object closed the socket", async () => {
    const { seen, wake, join } = world()
    const object = wake()
    const { client } = await join(object, "ada", { tags: ["m:ada"] })
    const bob = await join(object, "bob", { tags: ["m:bob"] })
    expect(await Effect.runPromise(object.live.closeTagged("m:ada", 1008, "revoked"))).toBe(1)
    await client.send(JSON.stringify({ type: "rename", to: "x", at: "2027-01-15T08:00:00.000Z" }))
    expect(seen).toEqual([])
    expect(client.closed).toEqual({ code: 1008, reason: "revoked" })
    expect(bob.client.closed).toBeNull()
  })

  // admits: integration: two sockets closed together each reading the other, still listed, as holding their tag, so it is never released
  it("orphans a tag whose sockets were all closed at once", async () => {
    const { harness, closes, wake, join } = world()
    const object = wake()
    for (const member of ["ada", "ida"]) await join(object, member, { tags: ["run:1"] })
    expect(await Effect.runPromise(object.live.closeTagged("run:1"))).toBe(2)
    await harness.sockets.settle()
    expect(closes.map(({ orphanedTags }) => orphanedTags)).toEqual([["run:1"], ["run:1"]])
  })
})

describe("HeraDurableSocket sends", () => {
  // admits: integration: one dead socket stopping a broadcast part way, among open and closing ones
  it("broadcasts past a dead socket and closes it", async () => {
    const { wake, join } = world()
    const object = wake()
    const [ada, bob, eve, zoe] = [await join(object, "ada"), await join(object, "bob"), await join(object, "eve"), await join(object, "zoe")]
    bob.server.send = () => {
      throw new TypeError("gone")
    }
    eve.server.close(1000, "")
    expect(await Effect.runPromise(object.live.broadcast({ type: "tick" }))).toEqual({ sent: 2, dropped: 1 })
    expect(bob.client.closed?.code).toBe(1011)
    expect(await Effect.runPromise(object.live.broadcast({ type: "tock" }, ({ member }) => member === "zoe"))).toEqual({ sent: 1, dropped: 0 })
    expect(ada.client.frames()).toEqual([{ type: "tick" }])
    expect(zoe.client.frames()).toEqual([{ type: "tick" }, { type: "tock" }])
    expect(await Effect.runPromise(object.live.send(eve.server, { type: "late" }))).toBe(false)
  })

  // admits: boundary-io: stored bytes that no longer fit the schema being trusted at one of the places a socket is met
  it.each(["readAttachment", "connections", "broadcast", "frame"] as const)("ends a socket whose attachment does not decode, met by %s", async (door) => {
    const logs: Array<LogEntry> = []
    const { seen, wake, join } = world({ logs })
    const object = wake()
    const bad = await join(object, "ada")
    const good = await join(object, "bob")
    bad.server.serializeAttachment({ member: 7, note: MARKER })
    if (door === "readAttachment") expect(await object.runWithTenantCtx(object.live.readAttachment(bad.server))).toEqual(Option.none())
    if (door === "connections") expect((await object.runWithTenantCtx(object.live.connections())).length).toBe(1)
    if (door === "broadcast") expect(await object.runWithTenantCtx(object.live.broadcast({ type: "tick" }))).toEqual({ sent: 1, dropped: 0 })
    if (door === "frame") await bad.client.send(JSON.stringify({ type: "rename", to: "x", at: "2027-01-15T08:00:00.000Z" }))
    expect(bad.client.closed).toEqual({ code: 1011, reason: "unreadable attachment" })
    expect(bad.client.received).toEqual([])
    expect(good.client.closed).toBeNull()
    expect(seen).toEqual([])
    expect(logs.map(({ event }) => event)).toEqual(["hera.socket.attachment_unreadable"])
    expect(JSON.stringify(logs)).not.toContain(MARKER)
  })

  // admits: integration: a purge that leaves clients attached to an emptied object, or a bad code that closes some of them
  it("closes everyone on a purge, and refuses a code no socket can be closed with", async () => {
    const { wake, join, tables } = world()
    const object = wake()
    const { client } = await join(object, "ada")
    await expect(Effect.runPromise(object.live.closeAll(1006))).rejects.toThrow(RangeError)
    expect(client.closed).toBeNull()
    await object.purgeStorage()
    expect(client.closed).toEqual({ code: 1001, reason: "going away" })
    expect(tables()).toEqual([])
  })

  // admits: integration: a failed connection leaving its tag held, or its error text in the log
  it("answers what a failed connection held, and logs its name only", async () => {
    const logs: Array<LogEntry> = []
    const { closes, wake, join } = world({ logs })
    const { client } = await join(wake(), "ada", { tags: ["m:ada"] })
    await client.fail(new RangeError(MARKER))
    expect(closes).toEqual([{ attachment: Option.some(viewer("ada")), orphanedTags: ["m:ada"] }])
    expect(logs).toMatchObject([{ event: "hera.socket.errored", defect_name: "RangeError" }])
    expect(JSON.stringify(logs)).not.toContain(MARKER)
  })
})
