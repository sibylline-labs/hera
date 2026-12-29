import * as Context from "effect/Context"
import * as Effect from "effect/Effect"
import * as References from "effect/References"
import * as Schema from "effect/Schema"
import { describe, expect, it } from "vitest"
import { Hera, HeraDurableSocket } from "../src/index"
import { makeTestDurableObjectState, makeTestSocketPair } from "../src/testing/durable-object/index"

const world = (maxEvents = 3) => {
  const harness = makeTestDurableObjectState()
  class FeedDO extends Hera.TenantDurableObject.configure({ service: "feed" }) {
    readonly live = HeraDurableSocket.make({
      ctx: this.ctx,
      attachment: Schema.Struct({ member: Schema.String }),
      discriminator: "t",
      replay: { db: this.db, maxEvents },
    })
  }
  const wake = () => new FeedDO(harness.state, {})
  const join = async (object: FeedDO, resumeFrom?: number) => {
    const { client, server } = makeTestSocketPair()
    const { replay } = await Effect.runPromise(object.live.accept(server, { attachment: { member: "ada" }, resumeFrom }))
    return { client, server, replay }
  }
  const publish = async (object: FeedDO, ...ns: ReadonlyArray<number>) => {
    for (const n of ns) await Effect.runPromise(object.live.publish({ n }))
  }
  const tables = () => harness.sqliteDb.prepare("SELECT name FROM sqlite_master").all()
  const stored = () => harness.sqliteDb.prepare("SELECT seq FROM _hera_socket_events ORDER BY seq").all().map((row) => Number((row as { seq: number }).seq))
  return { harness, wake, join, publish, tables, stored }
}
const event = (seq: number) => ({ t: "event", seq, event: { n: seq } })

describe("HeraDurableSocket replay", () => {
  // admits: integration: a connect, a resume or a broadcast that creates the table; only a publish may
  it("creates no table until the first publish", async () => {
    const { wake, join, publish, tables, stored } = world()
    const object = wake()
    const { client, replay } = await join(object, 0)
    expect(replay).toEqual({ resync: false, sent: 0, floor: 0, head: 0 })
    await Effect.runPromise(object.live.broadcast({ t: "tick" }))
    expect(tables()).toEqual([])
    await publish(object, 1)
    expect(stored()).toEqual([1])
    expect(client.frames()).toEqual([{ t: "tick" }, event(1)])
  })

  // admits: algorithmic: the edges of the window after a trim, off by one at the floor or past the head
  it.each([
    [2, { resync: false, sent: 3, floor: 3, head: 5 }],
    [4, { resync: false, sent: 1, floor: 3, head: 5 }],
    [5, { resync: false, sent: 0, floor: 3, head: 5 }],
    [1, { resync: true, sent: 0, floor: 3, head: 5 }],
    [6, { resync: true, sent: 0, floor: 3, head: 5 }],
    [-1, { resync: true, sent: 0, floor: 3, head: 5 }],
    [Number.NaN, { resync: true, sent: 0, floor: 3, head: 5 }],
  ])("resumes a new instance's client from cursor %s", async (cursor, expected) => {
    const { wake, join, publish, stored } = world()
    await publish(wake(), 1, 2, 3, 4, 5)
    expect(stored()).toEqual([3, 4, 5])
    const woken = wake()
    const { client, server, replay } = await join(woken, cursor)
    expect(replay).toEqual(expected)
    const answer = expected.resync ? [{ t: "resync", floor: 3, head: 5 }] : [3, 4, 5].filter((seq) => seq > cursor).map(event)
    expect(client.frames()).toEqual(answer)
    expect(await Effect.runPromise(woken.live.replay(server, cursor))).toEqual(expected)
    await publish(woken, 6)
    expect(client.frames()).toEqual([...answer, ...answer, event(6)])
  })

  // admits: integration: a cursor from before a purge read as caught up, or a purged object storing an event again
  it("resyncs a cursor the emptied log never reached, and refuses a publish after a purge", async () => {
    const { harness, wake, join, publish, tables } = world()
    const object = wake()
    await publish(object, 1, 2)
    await object.purgeStorage()
    expect((await Effect.runPromise(Effect.flip(object.live.publish({ n: 3 }))))._tag).toBe("HeraSqlError")
    expect(tables()).toEqual([])
    expect((await join(wake(), 2)).replay).toEqual({ resync: true, sent: 0, floor: 0, head: 0 })
    expect(harness.setAlarmCalls).toEqual([])
  })

  // admits: integration: an event published between an accept's read of the log and its accept is lost, and two publishes swap on the wire; both need a fiber that yields part way
  it("loses and reorders nothing wherever the other fiber's turn falls", async () => {
    for (let lead = 0; lead < 24; lead += 1) {
      const { wake, join, publish } = world(10)
      const object = wake()
      await publish(object, 1, 2)
      const early = await join(object, 0)
      const { client, server } = makeTestSocketPair()
      const later = Effect.forEach(Array.from({ length: lead }), () => Effect.yieldNow, { discard: true })
      await Effect.runPromise(
        Effect.all(
          [
            object.live.accept(server, { attachment: { member: "bob" }, resumeFrom: 0 }),
            Effect.andThen(later, object.live.publish({ n: "x" })),
            object.live.publish({ n: "y" }),
          ],
          { concurrency: "unbounded" }
        ).pipe(Effect.updateContext((context: Context.Context<never>) => Context.add(context, References.MaxOpsBeforeYield, 3)))
      )
      const seqs = (frames: ReadonlyArray<unknown>) => frames.map((frame) => (frame as { seq: number }).seq)
      expect(seqs(client.frames()), `lead ${lead}`).toEqual([1, 2, 3, 4])
      expect(seqs(early.client.frames()), `lead ${lead}`).toEqual([1, 2, 3, 4])
    }
  })
})
