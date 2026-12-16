import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import { describe, expect, it } from "vitest"
import {
  Hera,
  HeraAmbient,
  HeraAmbientConfigError,
  type HeraAmbientTx,
  type HeraBurstEvent,
  type HeraJobRegistry,
  type HeraJobScheduler,
  type SyncEffect,
} from "../src/index"
import { makeTestDurableObjectState } from "../src/testing/durable-object/index"

const T0 = Date.UTC(2026, 11, 16, 12, 0, 0)
const WINDOW = HeraAmbient.burstWindow({ quiescenceMs: 2_000, maxWindowMs: 5_000, maxMessages: 4, leaseMs: 2_000, maxAttempts: 2 })

class Inbox extends Hera.KeyedDurableObject.configure({ service: "inbox", migrations: [WINDOW.migration(1)] }) {
  static readonly jobs = {
    flush: (now: number, self: Inbox) => self.flush(now),
  } satisfies HeraJobRegistry<Inbox>
  declare readonly jobs: HeraJobScheduler<keyof typeof Inbox.jobs>
  readonly seen: Array<ReadonlyArray<string>> = []

  tx<A, E>(body: (tx: HeraAmbientTx) => SyncEffect<A, E>): A {
    return Effect.runSync(this.db.transactSync(body))
  }

  stage(event: HeraBurstEvent, now: number) {
    const jobs = this.jobs
    return this.tx((tx) =>
      tx.gen(function* () {
        const staged = yield* WINDOW.stage(tx, event, now)
        if (staged.status === "buffered") yield* jobs.schedule("flush", staged.flushAt)
        return staged
      })
    )
  }

  /** Judges every due burst, then answers when the window next has work. */
  flush(now: number): number | null {
    for (;;) {
      const { burst } = this.tx((tx) => WINDOW.claimDue(tx, now))
      if (burst === null) break
      this.seen.push(burst.messages.map((m) => m.payload))
      this.tx((tx) => WINDOW.settle(tx, burst))
    }
    return this.tx((tx) => WINDOW.nextFlushAt(tx))
  }

  count(table: string): number {
    if (!this.isInitialized()) return 0
    return Number(Effect.runSync(this.db.query<{ n: number }>(`SELECT COUNT(*) AS n FROM ${table}`))[0]?.n)
  }
}

function make() {
  const harness = makeTestDurableObjectState({ idName: "inbox", initialTimeMs: T0 })
  return { harness, inbox: new Inbox(harness.state, {}) }
}

const message = (eventId: string, payload: string, extra: Partial<HeraBurstEvent> = {}): HeraBurstEvent => ({
  eventId,
  scope: "c1",
  message: { payload },
  ...extra,
})

describe("HeraBurstWindow.stage", () => {
  // admits: integration: a stage rolled back with its caller must leave no dedup row, or the source's
  // redelivery of that event is dropped as a duplicate.
  it("dedupes, claims and buffers in the caller's transaction", () => {
    const { inbox } = make()
    const failed = Effect.runSyncExit(
      inbox.db.transactSync((tx) =>
        tx.gen(function* () {
          yield* WINDOW.stage(tx, message("e1", "hi", { claim: { key: "m1", kind: "mention" } }), T0)
          return yield* tx.fail("caller failed")
        })
      )
    )
    expect(Exit.isFailure(failed)).toBe(true)
    expect(inbox.count("ambient_burst_messages")).toBe(0)

    expect(inbox.stage(message("e1", "hi", { claim: { key: "m1", kind: "mention" } }), T0)).toMatchObject({ status: "buffered" })
    expect(inbox.stage(message("e1", "hi"), T0)).toEqual({ status: "duplicate", by: "event" })
    expect(inbox.stage({ eventId: "e2", scope: "c1", claim: { key: "m1", kind: "mention" } }, T0)).toEqual({ status: "duplicate", by: "claim" })
    expect(inbox.stage({ eventId: "e3", scope: "c1", claim: { key: "m1", kind: "bookmark" } }, T0)).toEqual({ status: "accepted" })
    expect(inbox.count("ambient_burst_messages")).toBe(1)
  })

  // admits: algorithmic: the flush time must slide with quiet, stop at the window, fire on the cap or a
  // summon, and never move back once reached.
  it("flushes after quiet, at the window, on the cap and on a summon", () => {
    const { inbox } = make()
    const at = (id: string, now: number, extra: Partial<HeraBurstEvent> = {}) => inbox.stage(message(id, id, extra), now)
    expect(at("a", T0)).toMatchObject({ flushAt: T0 + 2_000 })
    expect(at("b", T0 + 1_900)).toMatchObject({ flushAt: T0 + 3_900 })

    const busy = { thread: "busy" }
    at("w0", T0, busy)
    at("w1", T0 + 1_900, busy)
    expect(at("w2", T0 + 3_800, busy)).toMatchObject({ flushAt: T0 + 5_000 })

    const capped = { thread: "capped" }
    for (const [i, now] of [0, 100, 200].entries()) at(`c${i}`, T0 + now, capped)
    const full = at("c3", T0 + 300, capped)
    expect(full).toMatchObject({ flushAt: T0 + 300 })
    const next = at("c4", T0 + 400, capped)
    expect(next).toMatchObject({ flushAt: T0 + 2_400 })
    expect(next.status === "buffered" && full.status === "buffered" && next.burstId !== full.burstId).toBe(true)

    const summoned = { thread: "summoned" }
    expect(at("s0", T0, { ...summoned, message: { payload: "summon", immediate: true } })).toMatchObject({ flushAt: T0 })
    expect(at("s1", T0 + 50, summoned)).toMatchObject({ flushAt: T0 })
  })
})

describe("HeraBurstWindow.claimDue", () => {
  // admits: integration: payload rows must not outlive the last lease, and a lapsed claimer must not settle
  // a burst another lease holds.
  it("leases once, re-leases after a lapse, then purges the burst with its payloads", () => {
    const { inbox } = make()
    inbox.stage(message("a", "secret text"), T0)
    expect(inbox.tx((tx) => WINDOW.claimDue(tx, T0 + 1_999))).toEqual({ burst: null, purged: 0 })

    const first = inbox.tx((tx) => WINDOW.claimDue(tx, T0 + 2_000)).burst
    expect(first).toMatchObject({ attempt: 1, scope: "c1", thread: null, leaseUntil: T0 + 4_000 })
    expect(first?.messages).toEqual([{ eventId: "a", at: T0, payload: "secret text" }])
    expect(inbox.tx((tx) => WINDOW.claimDue(tx, T0 + 3_999)).burst).toBeNull()
    expect(inbox.stage(message("b", "later"), T0 + 2_500)).toMatchObject({ flushAt: T0 + 4_500 })
    expect(inbox.tx((tx) => WINDOW.nextFlushAt(tx))).toBe(T0 + 4_000)

    const second = inbox.tx((tx) => WINDOW.claimDue(tx, T0 + 4_000)).burst
    expect(second).toMatchObject({ id: first!.id, attempt: 2 })
    expect(inbox.tx((tx) => WINDOW.settle(tx, first!))).toBe(false)
    const later = inbox.tx((tx) => WINDOW.claimDue(tx, T0 + 4_500)).burst
    expect(later?.messages.map((m) => m.payload)).toEqual(["later"])
    expect(inbox.tx((tx) => WINDOW.settle(tx, later!))).toBe(true)

    expect(inbox.tx((tx) => WINDOW.claimDue(tx, T0 + 6_000))).toEqual({ burst: null, purged: 1 })
    expect(inbox.count("ambient_burst_messages")).toBe(0)
    expect(inbox.count("ambient_burst_bursts")).toBe(0)
    expect(inbox.tx((tx) => WINDOW.nextFlushAt(tx))).toBeNull()
  })

  // admits: integration: a flush time the composite alarm never reaches leaves raw payloads on disk; this
  // drives the window from the object's own job, as a consumer does.
  it("drains through the object's job and leaves no payload behind", async () => {
    const { harness, inbox } = make()
    inbox.stage(message("a", "one"), T0)
    inbox.stage(message("b", "two"), T0 + 500)
    expect(harness.getScheduledAlarm()).toBe(T0 + 2_000)

    harness.setClock(T0 + 2_000)
    await inbox.alarm()
    expect(inbox.seen).toEqual([])
    expect(harness.getScheduledAlarm()).toBe(T0 + 2_500)

    harness.setClock(T0 + 2_500)
    await inbox.alarm()
    expect(inbox.seen).toEqual([["one", "two"]])
    expect(inbox.count("ambient_burst_messages")).toBe(0)
    expect(inbox.jobs.nextAt("flush")).toBeNull()
  })
})

describe("HeraBurstWindow.define", () => {
  // admits: algorithmic: an option that makes the window meaningless must be refused at declaration.
  it("refuses a window shorter than its quiet period and a prefix that is not an identifier", () => {
    expect(() => HeraAmbient.burstWindow({ quiescenceMs: 10, maxWindowMs: 5 })).toThrow(HeraAmbientConfigError)
    expect(() => HeraAmbient.burstWindow({ tablePrefix: "x; DROP" })).toThrow(HeraAmbientConfigError)
    expect(() => HeraAmbient.burstWindow({ maxAttempts: 0 })).toThrow(HeraAmbientConfigError)
  })
})
