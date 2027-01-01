import * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"
import { describe, expect, it } from "vitest"
import { Hera, type HeraKeyedSyncTx } from "../src/index"
import {
  HeraOperation,
  type HeraOperationContext,
  type HeraOperationDefinition,
  HeraOperationFatalError,
  type HeraOperationRegistry,
} from "../src/server/durable-object/index"
import { makeTestDurableObjectState } from "../src/testing/durable-object/index"

const T0 = 1_700_000_000_000
const RETENTION = 10_000

type Run = HeraOperationDefinition<string, string>["run"]
const op = (run: Run, limits: Partial<HeraOperationDefinition<string, string>> = {}) =>
  HeraOperation.define({ payload: Schema.String, result: Schema.String, run, ...limits })

function setup(operations: HeraOperationRegistry) {
  class LifecycleDO extends Hera.TenantDurableObject.configure({ service: "lifecycle" }) {
    static readonly operations = operations
  }
  const harness = makeTestDurableObjectState({ initialTimeMs: T0 })
  const lines: Array<string> = []
  /** A fresh instance over the same storage: a restart, or with another version a deploy. */
  const wake = (deployVersion?: string) =>
    new LifecycleDO(harness.state, {}, { deployVersion, sink: (line) => void lines.push(line) })
  const logged = (msg: string) => lines.filter((line) => line.includes(`"${msg}"`)).length
  const count = (table: string) =>
    (harness.sqliteDb.prepare(`SELECT count(*) AS n FROM ${table}`).get() as { readonly n: number }).n
  return { harness, wake, logged, count }
}

type Tenant = ReturnType<ReturnType<typeof setup>["wake"]>

const enqueue = (tenant: Tenant, id: string, name = "work", payload = "p") =>
  Effect.runPromise(
    tenant.db.transactWithOutbox((tx: HeraKeyedSyncTx) => tx.enqueueOperation({ id, op: name, payload }))
  )

const status = (tenant: Tenant, id: string, name = "work") => tenant.operations.getOperationResult(name, id).status

describe("retentionMs", () => {
  // admits: integration: retention deletes a row a caller still retries against, live work, or a failure nobody has read
  it("deletes a completed operation once its window has passed since its last enqueue, and nothing else", async () => {
    let runs = 0
    const { harness, wake } = setup({
      work: op(() => `run ${(runs += 1)}`, { retentionMs: RETENTION }),
      kept: op(() => "done"),
      refused: op(() => Effect.fail(new HeraOperationFatalError({ reason: "no" })), { retentionMs: RETENTION }),
      waiting: op(() => Promise.reject(new Error("later")), { retentionMs: 1, backoff: { baseDelayMs: 300_000 } }),
    })
    const tenant = wake()
    await enqueue(tenant, "a")
    await enqueue(tenant, "k", "kept")
    await enqueue(tenant, "r", "refused")
    await tenant.alarm()
    expect(harness.setAlarmCalls.at(-1)).toBe(T0 + RETENTION)

    harness.setClock(T0 + RETENTION - 1)
    expect(await enqueue(tenant, "a")).toMatchObject({ created: false, status: "completed" })
    await enqueue(tenant, "w", "waiting")
    harness.setClock(T0 + RETENTION)
    await tenant.alarm()
    expect(status(tenant, "a")).toBe("completed")
    expect(harness.setAlarmCalls.at(-1)).toBe(T0 + 2 * RETENTION - 1)

    harness.setClock(T0 + 2 * RETENTION - 1)
    await tenant.alarm()
    expect(status(tenant, "a")).toBe("not_found")
    expect(status(tenant, "k", "kept")).toBe("completed")
    expect(status(tenant, "r", "refused")).toBe("failed")
    expect(status(tenant, "w", "waiting")).toBe("pending")
    expect(runs).toBe(1)
  })

  // admits: integration: an unusable window deletes a result at once, or arms a time the platform refuses, which ends every alarm pass
  it.each([Number.NaN, -1, Number.POSITIVE_INFINITY])("keeps the row for a retentionMs of %s", async (retentionMs) => {
    const { wake } = setup({ work: op(() => "done", { retentionMs }) })
    const tenant = wake()
    await enqueue(tenant, "a")
    await tenant.alarm()
    expect(status(tenant, "a")).toBe("completed")
    expect(tenant.getNextCompositeAlarmAt()).toBeNull()
  })

  // admits: integration: a definition that gains or drops its window leaves a backlog for ever, or deletes a row a caller just retried
  it("takes the window the definition declares now when a completed operation is enqueued again", async () => {
    const work = { retentionMs: undefined as number | undefined }
    const { harness, wake } = setup({
      work: Object.defineProperty(op(() => "done"), "retentionMs", { get: () => work.retentionMs }),
    })
    const tenant = wake()
    await enqueue(tenant, "a")
    await tenant.alarm()
    work.retentionMs = RETENTION
    await enqueue(tenant, "a")
    expect(tenant.getNextCompositeAlarmAt()).toBe(T0 + RETENTION)
    work.retentionMs = undefined
    harness.advanceClock(RETENTION - 1)
    await enqueue(tenant, "a")
    expect(tenant.getNextCompositeAlarmAt()).toBeNull()
  })

  // admits: algorithmic: workerd refuses an alarm too far ahead, which would end every alarm pass
  it("caps a finite window at a time the platform can arm", async () => {
    const { wake } = setup({ work: op(() => "done", { retentionMs: Number.MAX_VALUE }) })
    const tenant = wake()
    await enqueue(tenant, "a")
    await tenant.alarm()
    expect(tenant.getNextCompositeAlarmAt()).toBeLessThan(Date.UTC(2189, 0))
  })
})

describe("deployVersion", () => {
  // admits: integration: a crash loop renews a spent budget for ever, a deploy never does, or a late attempt of the old budget settles the new one
  it("renews a spent budget for a new version only, keeps its finished steps, and fences the old attempts", async () => {
    let steps = 0
    let fixed = false
    const seen: Array<HeraOperationContext> = []
    const { count, harness, logged, wake } = setup({
      work: op(
        (_payload, ctx) => {
          seen.push(ctx)
          return ctx.memoize("s", Schema.String, Effect.sync(() => `step ${(steps += 1)}`)).pipe(
            Effect.flatMap((value) => (fixed ? Effect.succeed(value) : Effect.fail(new Error("bug"))))
          )
        },
        { maxAttempts: 1 }
      ),
    })
    const first = wake("v1")
    await enqueue(first, "a")
    await first.alarm()
    expect(status(first, "a")).toBe("failed")

    const restarted = wake("v1")
    expect(status(restarted, "a")).toBe("failed")
    expect(restarted.getNextCompositeAlarmAt()).toBeNull()
    expect(await enqueue(restarted, "a")).toMatchObject({ created: false, status: "failed", generation: 1 })
    expect(logged("hera.operations.renewed")).toBe(0)

    fixed = true
    harness.advanceClock(5)
    const deployed = wake("v2")
    expect(deployed.operations.getOperationResult("work", "a")).toMatchObject({ status: "pending", attempt: 0, nextAttemptAt: T0 + 5 })
    expect(logged("hera.operations.renewed")).toBe(1)
    const late = await Effect.runPromiseExit(seen[0]!.memoize("late", Schema.String, Effect.succeed("stale")))
    expect(late._tag).toBe("Failure")
    await deployed.alarm()
    expect(deployed.operations.getOperationResult("work", "a")).toEqual({ status: "completed", result: "step 1" })
    expect(seen.map((ctx) => [ctx.generation, ctx.attempt])).toEqual([[1, 1], [2, 1]])
    expect(count("_hera_operation_memos")).toBe(0)
  })

  // admits: integration: the deploy itself interrupts the last attempt, and the wake has passed when its lease ends
  it("renews a budget from an earlier version that runs out under this one, once", async () => {
    let runs = 0
    const { harness, logged, wake } = setup({
      work: op(() => {
        runs += 1
        return runs === 1 ? new Promise<string>(() => undefined) : Promise.reject(new Error("still broken"))
      }, { maxAttempts: 1 }),
    })
    const first = wake("v1")
    await enqueue(first, "a")
    void first.alarm()
    await expect.poll(() => runs).toBe(1)

    const deployed = wake("v2")
    const fire = async () => {
      harness.setClock(Math.max(harness.nowMs(), deployed.getNextCompositeAlarmAt() ?? 0))
      await deployed.alarm()
    }
    await fire()
    expect(status(deployed, "a")).toBe("pending")
    expect(logged("hera.operations.failed")).toBe(0)
    await fire()
    expect(status(deployed, "a")).toBe("failed")
    expect(deployed.getNextCompositeAlarmAt()).toBeNull()
    expect([runs, logged("hera.operations.renewed"), logged("hera.operations.failed")]).toEqual([2, 1, 1])
  })

  // admits: integration: a refusal no retry can change is repeated on every deploy, or an object that names no version starts renewing
  it("never renews a fatal failure, or anything without a version", async () => {
    const { count, wake } = setup({
      work: op((_payload, ctx) =>
        ctx.memoize("s", Schema.String, Effect.succeed("x")).pipe(
          Effect.andThen(Effect.fail(new HeraOperationFatalError({ reason: "locked" })))
        )
      ),
      spent: op(() => Promise.reject(new Error("no")), { maxAttempts: 1 }),
    })
    const first = wake("v1")
    await enqueue(first, "fatal")
    await first.alarm()
    const unversioned = wake(" ")
    await enqueue(unversioned, "spent", "spent")
    await unversioned.alarm()
    const deployed = wake("v2")
    expect([status(deployed, "fatal"), status(deployed, "spent", "spent")]).toEqual(["failed", "failed"])
    expect(count("_hera_operation_memos")).toBe(0)
  })

  // admits: integration: a purge leaves the steps an exhausted operation kept, which nothing would ever delete
  it("purges an exhausted operation with the steps it kept", async () => {
    const { count, harness, wake } = setup({
      work: op((_payload, ctx) =>
        ctx.memoize("s", Schema.String, Effect.succeed("x")).pipe(Effect.andThen(Effect.fail(new Error("no")))),
        { maxAttempts: 1 }
      ),
    })
    const tenant = wake("v1")
    await enqueue(tenant, "a")
    await tenant.alarm()
    expect(count("_hera_operation_memos")).toBe(1)
    harness.advanceClock(1)
    expect(await Effect.runPromise(tenant.operations.purgeOperationsBefore(harness.nowMs()))).toBe(1)
    expect(count("_hera_operation_memos")).toBe(0)
  })
})

describe("cancelOperation and monotonic drainStatus", () => {
  // admits: integration: cancelling an in-flight operation must abort its signal, block further memoize steps, and keep drainStatus un-drained until its lease expires
  it("aborts an in-flight attempt, stops further memoize hops, and holds drainStatus until lease expiry", async () => {
    let secondHopRan = false
    let signalAborted = false
    let releaseAttempt!: () => void
    const blocked = new Promise<void>((resolve) => {
      releaseAttempt = resolve
    })
    let started!: () => void
    const atHop1 = new Promise<void>((resolve) => {
      started = resolve
    })

    const { harness, wake } = setup({
      work: op(
        (_payload, ctx) =>
          Effect.gen(function* () {
            yield* ctx.memoize(
              "hop-1",
              Schema.String,
              Effect.promise(async () => {
                ctx.signal.addEventListener("abort", () => {
                  signalAborted = true
                })
                started()
                await blocked
                return "v1"
              })
            )
            yield* ctx.memoize(
              "hop-2",
              Schema.String,
              Effect.sync(() => {
                secondHopRan = true
                return "v2"
              })
            )
            return "done"
          }),
        { attemptTimeoutMs: 30_000 }
      ),
    })

    const tenant = wake()
    await enqueue(tenant, "op-cancel")
    const running = tenant.alarm()
    await atHop1

    const cancelled = await Effect.runPromise(tenant.operations.cancelOperation("op-cancel"))
    expect(cancelled).toBe(true)
    expect(signalAborted).toBe(true)
    expect(tenant.operations.getOperationResult("work", "op-cancel")).toMatchObject({
      status: "failed",
      cancelled: true,
      drainUntil: T0 + 30_000,
    })
    expect(tenant.operations.getDrainStatus("work", "op-cancel")).toEqual({
      drained: false,
      waitUntilMs: T0 + 30_000,
    })

    releaseAttempt()
    await running
    expect(secondHopRan).toBe(false)

    // Still waiting until T0 + 30_000, then drained.
    harness.setClock(T0 + 29_999)
    expect(tenant.operations.getDrainStatus("work", "op-cancel")).toEqual({
      drained: false,
      waitUntilMs: T0 + 30_000,
    })
    harness.setClock(T0 + 30_000)
    expect(tenant.operations.getDrainStatus("work", "op-cancel")).toEqual({ drained: true })
  })

  // admits: integration: a later attempt failing cleanly must never clear an earlier timed-out attempt's monotonic drainUntil
  it("preserves monotonic drainUntil across a subsequent clean failure", async () => {
    let calls = 0
    const { harness, wake } = setup({
      work: op(
        () => {
          calls += 1
          if (calls === 1) return Effect.never
          return Effect.fail(new HeraOperationFatalError({ reason: "no-template" }))
        },
        { attemptTimeoutMs: 50, backoff: { baseDelayMs: 10, maxDelayMs: 10 } }
      ),
    })

    const tenant = wake()
    await enqueue(tenant, "op-mono")
    // Attempt 1 times out against real sleep(50) while virtual clock stays at T0 (leaseUntil = T0 + 50).
    await tenant.alarm()
    expect(tenant.operations.getOperationResult("work", "op-mono").status).toBe("pending")

    // Advance virtual clock by 15ms (inside Attempt 1's T0 + 50 lease window) so Attempt 2 runs and fails fatally.
    harness.setClock(T0 + 15)
    await tenant.alarm()
    const res = tenant.operations.getOperationResult("work", "op-mono")
    expect(res).toMatchObject({ status: "failed", drainUntil: T0 + 50 })
    expect(tenant.operations.getDrainStatus("work", "op-mono")).toEqual({
      drained: false,
      waitUntilMs: T0 + 50,
    })

    harness.setClock(T0 + 50)
    expect(tenant.operations.getDrainStatus("work", "op-mono")).toEqual({ drained: true })
  })
})
