import * as Effect from "effect/Effect"
import { describe, expect, it } from "vitest"
import { Hera, HeraResourceFence } from "../src/index"
import { makeTestDurableObjectState } from "../src/testing/durable-object/index"

const T0 = 1_700_000_000_000

class FencedDO extends Hera.TenantDurableObject.configure({ service: "fenced-do" }) {}

function makeDO(initialTimeMs = T0) {
  const harness = makeTestDurableObjectState({ initialTimeMs })
  const obj = new FencedDO(harness.state, {})
  return { harness, obj }
}

describe("HeraResourceFence", () => {
  // admits: integration: a later non-timeout attempt finishing cleanly must never clear an earlier timed-out attempt's monotonic drain floor
  it("preserves an abandoned attempt's drain window when a subsequent attempt finishes cleanly", () => {
    const { obj } = makeDO(T0)

    const a0 = Effect.runSync(
      obj.db.transactSync((tx) =>
        HeraResourceFence.acquire(tx, "verifier", { attemptId: "a0", leaseMs: 120_000, nowMs: T0 })
      )
    )
    expect(a0).toEqual({ ok: true, attemptId: "a0", leaseUntil: T0 + 120_000 })

    // Attempt 0 times out at T+60s: abandoned floor must stay >= T+120s.
    const abandoned = Effect.runSync(
      obj.db.transactSync((tx) =>
        HeraResourceFence.abandon(tx, "verifier", "a0", { fenceUntil: T0 + 120_000, nowMs: T0 + 60_000 })
      )
    )
    expect(abandoned.abandonedUntil).toBe(T0 + 120_000)

    // Attempt 1 acquires at T+66s and finishes cleanly (e.g. missing template or 503).
    const a1 = Effect.runSync(
      obj.db.transactSync((tx) =>
        HeraResourceFence.acquire(tx, "verifier", { attemptId: "a1", leaseMs: 120_000, nowMs: T0 + 66_000 })
      )
    )
    expect(a1.ok).toBe(true)

    Effect.runSync(
      obj.db.transactSync(function* (tx) {
        yield* HeraResourceFence.finish(tx, "verifier", "a1")
        yield* HeraResourceFence.close(tx, "verifier", T0 + 66_000)
      })
    )

    // Drain must STILL wait until T+120s even though Attempt 1 finished cleanly!
    const at66 = Effect.runSync(
      obj.db.transactSync((tx) => HeraResourceFence.drainStatus(tx, "verifier", T0 + 66_000))
    )
    expect(at66).toEqual({
      drained: false,
      closed: true,
      waitUntilMs: T0 + 120_000,
      activeCount: 0,
      abandonedUntil: T0 + 120_000,
    })

    const allAt66 = Effect.runSync(
      obj.db.transactSync((tx) => HeraResourceFence.drainStatusAll(tx, T0 + 66_000))
    )
    expect(allAt66).toEqual({
      drained: false,
      waitUntilMs: T0 + 120_000,
      activeCount: 0,
      keys: ["verifier"],
    })

    // Once wall clock reaches T+120s, both single-key and all-key drain report drained.
    const at120 = Effect.runSync(
      obj.db.transactSync((tx) => HeraResourceFence.drainStatus(tx, "verifier", T0 + 120_000))
    )
    expect(at120).toEqual({ drained: true, closed: true })
    const allAt120 = Effect.runSync(
      obj.db.transactSync((tx) => HeraResourceFence.drainStatusAll(tx, T0 + 120_000))
    )
    expect(allAt120).toEqual({ drained: true })
  })

  // admits: integration: closing a fence during an in-flight attempt causes pre-hop renew/isHeld to fail closed and blocks future acquires
  it("refuses acquire and pre-hop renew once closed, and supports singleFlight exclusion", () => {
    const { obj } = makeDO(T0)

    const a0 = Effect.runSync(
      obj.db.transactSync((tx) =>
        HeraResourceFence.acquire(tx, "grant", {
          attemptId: "a0",
          leaseMs: 30_000,
          nowMs: T0,
          singleFlight: true,
        })
      )
    )
    expect(a0.ok).toBe(true)

    const overlap = Effect.runSync(
      obj.db.transactSync((tx) =>
        HeraResourceFence.acquire(tx, "grant", {
          attemptId: "a1",
          leaseMs: 30_000,
          nowMs: T0 + 5_000,
          singleFlight: true,
        })
      )
    )
    expect(overlap).toEqual({ ok: false, reason: "busy", waitUntilMs: T0 + 30_000 })

    const renewed = Effect.runSync(
      obj.db.transactSync((tx) =>
        HeraResourceFence.renew(tx, "grant", "a0", { leaseMs: 30_000, nowMs: T0 + 10_000 })
      )
    )
    expect(renewed).toEqual({ ok: true, leaseUntil: T0 + 40_000 })

    Effect.runSync(obj.db.transactSync((tx) => HeraResourceFence.closeAll(tx, T0 + 15_000)))

    const afterClose = Effect.runSync(
      obj.db.transactSync((tx) =>
        HeraResourceFence.renew(tx, "grant", "a0", { leaseMs: 30_000, nowMs: T0 + 15_000 })
      )
    )
    expect(afterClose).toEqual({ ok: false, reason: "closed" })
    expect(
      Effect.runSync(obj.db.transactSync((tx) => HeraResourceFence.isHeld(tx, "grant", "a0", T0 + 15_000)))
    ).toBe(false)

    const reopen = Effect.runSync(
      obj.db.transactSync((tx) =>
        HeraResourceFence.acquire(tx, "grant", { attemptId: "a2", leaseMs: 30_000, nowMs: T0 + 15_000 })
      )
    )
    expect(reopen).toEqual({ ok: false, reason: "closed" })

    // Even after close, live attempt a0 keeps drainStatus false until finished or expired.
    expect(
      Effect.runSync(obj.db.transactSync((tx) => HeraResourceFence.drainStatus(tx, "grant", T0 + 15_000)))
    ).toEqual({
      drained: false,
      closed: true,
      waitUntilMs: T0 + 40_000,
      activeCount: 1,
      abandonedUntil: null,
    })

    Effect.runSync(obj.db.transactSync((tx) => HeraResourceFence.finish(tx, "grant", "a0")))
    expect(
      Effect.runSync(obj.db.transactSync((tx) => HeraResourceFence.drainStatus(tx, "grant", T0 + 15_000)))
    ).toEqual({ drained: true, closed: true })
  })
})
