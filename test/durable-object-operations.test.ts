import * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"
import { describe, expect, expectTypeOf, it } from "vitest"
import { Hera, type HeraKeyedSyncTx } from "../src/index"
import {
  HeraOperation,
  type HeraOperationContext,
  type HeraOperationDefinition,
  HeraOperationFatalError,
  type HeraOperationInput,
  type HeraOperationRegistry,
  type HeraOperationResult,
  type HeraOperations,
} from "../src/server/durable-object/index"
import { canonicalJson } from "../src/server/durable-object/operations/canonical-json"
import { makeTestDurableObjectState } from "../src/testing/durable-object/index"

const T0 = 1_700_000_000_000
/** Joined at run time, so no source line holds a whole token. */
const FAKE_KEY = ["sk", "live", "abcdefghijklmnop"].join("_")

const Payload = Schema.Struct({ org: Schema.String, tags: Schema.optional(Schema.Array(Schema.String)) })
type Payload = typeof Payload.Type
type Run = HeraOperationDefinition<Payload, string>["run"]
type Limits = Pick<HeraOperationDefinition<Payload, string>, "attemptTimeoutMs" | "maxAttempts" | "backoff" | "isRetryable">

const removal = (run: Run, limits: Limits = {}) =>
  HeraOperation.define({ payload: Payload, result: Schema.String, run, ...limits })

function setup(operations: HeraOperationRegistry) {
  class OpsDO extends Hera.TenantDurableObject.configure({
    service: "ops",
    migrations: [{ version: 1, name: "001_orgs", sql: "CREATE TABLE orgs (id TEXT PRIMARY KEY)" }],
  }) {
    static readonly operations = operations
  }
  const harness = makeTestDurableObjectState({ initialTimeMs: T0 })
  const lines: Array<Record<string, unknown>> = []
  const make = () =>
    new OpsDO(harness.state, {}, { sink: (line) => void lines.push(JSON.parse(line) as Record<string, unknown>) })
  const logged = (msg: string) => lines.filter((line) => JSON.stringify(line).includes(`"${msg}"`))
  const count = (table: string) =>
    (harness.sqliteDb.prepare(`SELECT count(*) AS n FROM ${table}`).get() as { readonly n: number }).n
  const tenant = make()
  /** Fires the alarm at the operation's next due time. */
  const fireNext = async (object = tenant) => {
    harness.setClock(Math.max(harness.nowMs(), object.getNextCompositeAlarmAt() ?? harness.nowMs()))
    await object.alarm()
  }
  return { harness, make, tenant, lines, logged, count, fireNext }
}

type Tenant = ReturnType<typeof setup>["tenant"]

const transact = <A, E>(tenant: Tenant, body: (tx: HeraKeyedSyncTx) => Effect.Effect<A, E>) =>
  tenant.runWithTenantCtx(tenant.db.transactWithOutbox(body as never) as Effect.Effect<A, E>)

const enqueue = (tenant: Tenant, input: Partial<HeraOperationInput> = {}) =>
  transact(tenant, (tx) => tx.enqueueOperation({ id: "o1", op: "remove", payload: { org: "a" }, ...input }))

const deferred = <A = void>() => {
  let open!: (value: A) => void
  const opened = new Promise<A>((resolve) => {
    open = resolve
  })
  return { open, opened }
}

describe("registering an operation", () => {
  // admits: algorithmic: a reordered payload conflicts with itself, or two different payloads compare equal
  it("writes one text per payload, whatever the key order", () => {
    const text = canonicalJson({ b: [{ d: 1, c: null }], a: "x", gone: undefined })
    expect(text).toBe('{"a":"x","b":[{"c":null,"d":1}]}')
    expect(canonicalJson({ a: "x", b: [{ c: null, d: 1 }] })).toBe(text)
    expect(canonicalJson([1, 2])).not.toBe(canonicalJson([2, 1]))
    expect(canonicalJson(JSON.parse('{"__proto__":1}'))).not.toBe(canonicalJson({}))
    expect(canonicalJson(undefined)).toBe("null")
  })

  // admits: integration: the operation and the domain write part ways on a rollback, or nothing wakes the object to run it
  it("commits or rolls back with the domain write, and arms the alarm for a new operation only", async () => {
    const { count, harness, tenant } = setup({ remove: removal(() => "done") })
    const write = (fail: boolean) =>
      Effect.runPromiseExit(
        tenant.db.transactWithOutbox(function* (tx) {
          yield* tx.exec("INSERT INTO orgs (id) VALUES ('a')")
          yield* tx.enqueueOperation({ id: "o1", op: "remove", payload: { org: "a" } })
          if (fail) yield* tx.die(new Error("roll back"))
        })
      )
    expect((await write(true))._tag).toBe("Failure")
    expect(harness.setAlarmCalls).toEqual([])
    expect(tenant.operations.getOperationResult("remove", "o1")).toEqual({ status: "not_found" })

    await write(false)
    expect(count("orgs")).toBe(1)
    expect(harness.setAlarmCalls).toEqual([T0 + 1])
    expect(tenant.operations.getOperationResult("remove", "o1")).toEqual({
      status: "pending",
      attempt: 0,
      nextAttemptAt: T0,
      lastError: null,
    })
    await enqueue(tenant)
    expect(harness.setAlarmCalls).toHaveLength(1)
  })

  // admits: integration: a repeated enqueue runs the work twice, or answers another payload's result; stored rows across statuses
  it("answers the stored operation for the same payload, and refuses another payload or op", async () => {
    let runs = 0
    const { tenant } = setup({ remove: removal(() => `run ${(runs += 1)}`), other: removal(() => "other") })
    const payload = { org: "a", tags: ["x"] }
    const reordered = { tags: ["x"], org: "a" }
    expect(await enqueue(tenant, { payload })).toMatchObject({ created: true, status: "pending", generation: 1 })
    expect(await enqueue(tenant, { payload: reordered })).toMatchObject({ created: false, status: "pending", generation: 1 })
    await tenant.alarm()
    expect(await enqueue(tenant, { payload: reordered })).toMatchObject({ created: false, status: "completed", attempt: 1 })
    await tenant.alarm()

    await expect(enqueue(tenant, { payload: { org: "b" } })).rejects.toMatchObject({
      _tag: "HeraOperationConflictError",
      code: "idempotency_conflict",
      conflict: "payload",
    })
    await expect(enqueue(tenant, { op: "other", payload })).rejects.toMatchObject({ conflict: "op" })
    expect(tenant.operations.getOperationResult("remove", "o1")).toEqual({ status: "completed", result: "run 1" })
    expect(tenant.operations.getOperationResult("other", "o1")).toEqual({ status: "not_found" })
    expect(await enqueue(tenant, { channel: "second", payload: { org: "b" } })).toMatchObject({ created: true, generation: 2 })
  })

  // admits: integration: an operation nothing can run is accepted and fails later, away from its caller
  it("refuses an unregistered op, an empty id and a payload its schema refuses, without echoing it", async () => {
    const { tenant } = setup({ remove: removal(() => "done") })
    for (const input of [{ op: "nope" }, { op: "toString" }, { id: " " }, { channel: "" }]) {
      await expect(enqueue(tenant, input)).rejects.toMatchObject({ _tag: "HeraOperationError" })
    }
    const refused = await enqueue(tenant, { payload: { org: 42_4242 } }).catch((err: unknown) => err)
    expect(refused).toMatchObject({ _tag: "HeraOperationError", operation: "enqueueOperation" })
    expect((refused as { readonly reason: string }).reason).not.toContain("424242")
    expect(tenant.getNextCompositeAlarmAt()).toBeNull()
  })
})

describe("attempts and steps", () => {
  // admits: integration: a finished external call is repeated after a failure or a lost instance, or its value outlives the operation
  it.each(["fails", "is lost with its instance"])("skips a finished step when the attempt after it %s", async (how) => {
    const calls: Array<string> = []
    const { opened } = deferred<string>()
    const step = (ctx: HeraOperationContext, name: string, body: () => Promise<string>) =>
      ctx.memoize(name, Schema.String, Effect.promise(body))
    const { count, fireNext, harness, make, tenant } = setup({
      remove: removal((payload, ctx) =>
        Effect.gen(function* () {
          const ticket = yield* step(ctx, "step1", async () => {
            calls.push("step1")
            return `ticket-${payload.org}`
          })
          calls.push(`step2 attempt ${ctx.attempt}`)
          if (ctx.attempt === 1) {
            if (how === "fails") return yield* Effect.fail(new Error("upstream 503"))
            yield* Effect.promise(() => opened)
          }
          return ticket
        })
      ),
    })
    await enqueue(tenant)
    if (how === "fails") {
      await tenant.alarm()
      expect(tenant.operations.getOperationResult("remove", "o1")).toEqual({
        status: "pending",
        attempt: 1,
        nextAttemptAt: T0 + 1_000,
        lastError: "upstream 503",
      })
      expect(harness.getScheduledAlarm()).toBe(T0 + 1_000)
    } else {
      void tenant.alarm()
      await expect.poll(() => calls.length).toBe(2)
      expect(tenant.getNextCompositeAlarmAt()).toBe(T0 + 60_000)
    }
    expect(count("_hera_operation_memos")).toBe(1)

    const woken = make()
    await fireNext(woken)
    expect(calls).toEqual(["step1", "step2 attempt 1", "step2 attempt 2"])
    expect(woken.operations.getOperationResult("remove", "o1")).toEqual({ status: "completed", result: "ticket-a" })
    expect(count("_hera_operation_memos")).toBe(0)
    expect(woken.getNextCompositeAlarmAt()).toBeNull()
  })

  // admits: integration: an attempt that outlived its lease overwrites the newer result, or goes on to its next external call; an interleaving
  it("fences an attempt that finishes after a newer one", async () => {
    const { open, opened } = deferred()
    const calls: Array<string> = []
    let late: Promise<unknown> | undefined
    const { fireNext, make, tenant } = setup({
      remove: removal((_payload, ctx) =>
        Effect.gen(function* () {
          if (ctx.attempt === 1) {
            yield* Effect.promise(() => opened)
            late = Effect.runPromise(ctx.memoize("after", Schema.Void, Effect.sync(() => void calls.push("late step"))))
              .catch((err: unknown) => err)
          }
          return `attempt ${ctx.attempt}`
        })
      ),
    })
    await enqueue(tenant)
    const first = tenant.alarm()
    const woken = make()
    await fireNext(woken)
    expect(woken.operations.getOperationResult("remove", "o1")).toEqual({ status: "completed", result: "attempt 2" })

    open()
    await first
    expect(tenant.operations.getOperationResult("remove", "o1")).toEqual({ status: "completed", result: "attempt 2" })
    expect(await late).toMatchObject({ _tag: "HeraOperationError", operation: "memoize" })
    expect(calls).toEqual([])
  })

  // admits: integration: an id registered again after a purge is settled, or given a memo, by an attempt of the one it replaced
  it("fences an attempt of a purged operation from the one that reused its id", async () => {
    const { open, opened } = deferred()
    let zombie: HeraOperationContext | undefined
    const { count, fireNext, harness, make, tenant } = setup({
      remove: removal((_payload, ctx) => {
        if (zombie !== undefined) return ctx.generation === 1 ? "second" : Promise.reject(new Error("not yet"))
        zombie = ctx
        return opened.then(() => "zombie")
      }),
    })
    await enqueue(tenant)
    const first = tenant.alarm()
    const woken = make()
    await fireNext(woken)
    harness.advanceClock(1)
    expect(await woken.runWithTenantCtx(woken.operations.purgeOperationsBefore(harness.nowMs()))).toBe(1)
    expect(await enqueue(woken)).toMatchObject({ created: true, generation: 2 })
    await woken.alarm()

    const memo = await Effect.runPromiseExit(zombie!.memoize("s", Schema.String, Effect.succeed("stale")))
    expect(memo._tag).toBe("Failure")
    open()
    await first
    expect(woken.operations.getOperationResult("remove", "o1")).toMatchObject({ status: "pending", attempt: 1, lastError: "not yet" })
    expect(count("_hera_operation_memos")).toBe(0)
  })

  // admits: integration: a stuck handler holds the alarm for ever, or its request is never told to stop; a real timer races a promise
  it("times an attempt out, aborts its signal and retries it whatever isRetryable says", async () => {
    const aborted: Array<boolean> = []
    const { fireNext, tenant } = setup({
      remove: removal(
        (_payload, { attempt, signal }) =>
          attempt === 2
            ? "done"
            : new Promise<string>(() => signal.addEventListener("abort", () => void aborted.push(signal.aborted))),
        { attemptTimeoutMs: 10, isRetryable: () => false }
      ),
    })
    await enqueue(tenant)
    await tenant.alarm()
    expect(aborted).toEqual([true])
    expect(tenant.operations.getOperationResult("remove", "o1")).toMatchObject({
      status: "pending",
      lastError: "The attempt timed out after 10 ms",
    })
    await fireNext()
    expect(tenant.operations.getOperationResult("remove", "o1")).toEqual({ status: "completed", result: "done" })
  })

  // admits: integration: a step that settles during its timed-out attempt's backoff decides what the next attempt reads; the two interleave
  it("stores no step that finishes after its attempt timed out", async () => {
    const { open, opened } = deferred<string>()
    let late: Promise<unknown> | undefined
    const { count, fireNext, tenant } = setup({
      remove: removal(
        (_payload, ctx) => {
          if (ctx.attempt > 1) return ctx.memoize("s", Schema.String, Effect.succeed("fresh"))
          late = Effect.runPromise(ctx.memoize("s", Schema.String, Effect.promise(() => opened))).catch((err: unknown) => err)
          return new Promise<string>(() => {})
        },
        { attemptTimeoutMs: 10 }
      ),
    })
    await enqueue(tenant)
    await tenant.alarm()
    expect(tenant.operations.getOperationResult("remove", "o1")).toMatchObject({ status: "pending", attempt: 1 })

    open("late")
    expect(await late).toMatchObject({ _tag: "HeraOperationError", operation: "memoize" })
    expect(count("_hera_operation_memos")).toBe(0)
    await fireNext()
    expect(tenant.operations.getOperationResult("remove", "o1")).toEqual({ status: "completed", result: "fresh" })
  })
})

describe("operations that fail for good", () => {
  // admits: integration: a refusal no retry can change burns every attempt, or a value that cannot be stored repeats its side effect
  it.each([
    ["the fatal error", () => Effect.fail(new HeraOperationFatalError({ reason: "org is locked" })), {}, "org is locked"],
    ["the predicate", () => Promise.reject(new Error("409 locked")), { isRetryable: (e) => !String(e).includes("409") }, "409 locked"],
    ["an unstorable result", () => 42 as unknown as string, {}, "The result"],
    [
      "an unstorable step value",
      (_payload, ctx) => ctx.memoize("s", Schema.String, Effect.succeed(42 as unknown as string)),
      {},
      "The value of step s",
    ],
  ] as ReadonlyArray<[string, Run, Limits, string]>)("settles on attempt 1 for %s", async (_name, run, limits, reason) => {
    const { logged, tenant } = setup({ remove: removal(run, limits) })
    await enqueue(tenant)
    await tenant.alarm()
    expect(tenant.operations.getOperationResult("remove", "o1")).toEqual({ status: "failed", error: expect.stringContaining(reason) })
    expect(tenant.getNextCompositeAlarmAt()).toBeNull()
    expect(logged("hera.operations.failed")).toHaveLength(1)
  })

  // admits: integration: retries never end, ignore the cap, or put a credential or the payload in storage or the log
  it("backs off to maxAttempts, then stores and logs a redacted reason", async () => {
    let runs = 0
    const { fireNext, harness, lines, logged, tenant } = setup({
      remove: removal(
        () => {
          runs += 1
          harness.advanceClock(60_000)
          return Promise.reject(new Error(`refused ${FAKE_KEY}`))
        },
        { maxAttempts: 4, backoff: { baseDelayMs: 1_000, maxDelayMs: 2_000 } }
      ),
    })
    await enqueue(tenant, { payload: { org: "patient-zero" } })
    const delays: Array<number> = []
    for (let i = 0; i < 6; i += 1) {
      await fireNext()
      const at = tenant.getNextCompositeAlarmAt()
      if (at !== null) delays.push(at - harness.nowMs())
    }
    expect(runs).toBe(4)
    expect(delays).toEqual([1_000, 2_000, 2_000])
    const result = tenant.operations.getOperationResult("remove", "o1")
    expect(result.status).toBe("failed")
    expect(logged("hera.operations.retrying")).toHaveLength(3)
    expect(logged("hera.operations.failed")).toHaveLength(1)
    expect(JSON.stringify([result, lines])).not.toContain(FAKE_KEY)
    expect(JSON.stringify(lines)).not.toContain("patient-zero")
  })

  // admits: integration: an operation that kills its object is run again for ever; the claim is the only trace the attempt leaves
  it("fails an operation whose last attempt never finished, without running it again", async () => {
    let runs = 0
    const { fireNext, make, tenant } = setup({
      remove: removal(() => new Promise<string>(() => void (runs += 1)), { maxAttempts: 1 }),
    })
    await enqueue(tenant)
    void tenant.alarm()
    await expect.poll(() => runs).toBe(1)
    const woken = make()
    await fireNext(woken)
    expect(woken.operations.getOperationResult("remove", "o1")).toEqual({ status: "failed", error: "The last attempt did not finish" })
    expect(runs).toBe(1)
  })
})

describe("retention and storage", () => {
  // admits: integration: a purge deletes live work, another channel's records, or a result no one has read yet
  it("purges one channel's operations that settled before the cutoff", async () => {
    const { harness, tenant } = setup({ remove: removal((p) => (p.org === "slow" ? Promise.reject(new Error("no")) : p.org)) })
    const status = (id: string, channel?: string) => tenant.operations.getOperationResult("remove", id, channel).status
    const purge = (cutoffMs: number, channel?: string) =>
      tenant.runWithTenantCtx(tenant.operations.purgeOperationsBefore(cutoffMs, channel))
    await enqueue(tenant, { id: "old" })
    await enqueue(tenant, { id: "old", channel: "second" })
    await enqueue(tenant, { id: "slow", payload: { org: "slow" } })
    await tenant.alarm()
    harness.advanceClock(500)
    await enqueue(tenant, { id: "new" })
    await tenant.alarm()

    expect(await purge(T0)).toBe(0)
    expect(await purge(T0 + 500)).toBe(1)
    expect([status("old"), status("new"), status("slow"), status("old", "second")]).toEqual([
      "not_found",
      "completed",
      "pending",
      "completed",
    ])
    expect(await purge(T0 + 500, "second")).toBe(1)
    await expect(purge(Number.NaN)).rejects.toMatchObject({ operation: "purgeOperationsBefore" })
  })

  const tables = (harness: ReturnType<typeof setup>["harness"]) =>
    harness.sqliteDb.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all()

  // admits: integration: a read creates a database for an id nobody used, or a late attempt re-creates one that was purged
  it("writes nothing on a read of an unused object, or after a storage purge", async () => {
    let purge: () => Promise<void> = async () => undefined
    const { harness, logged, tenant } = setup({
      remove: removal((_payload, ctx) =>
        Effect.promise(() => purge()).pipe(Effect.andThen(ctx.memoize("s", Schema.String, Effect.succeed("late"))))
      ),
    })
    expect(tenant.operations.getOperationResult("remove", "o1")).toEqual({ status: "not_found" })
    expect(await tenant.runWithTenantCtx(tenant.operations.purgeOperationsBefore(T0))).toBe(0)
    expect(tables(harness)).toEqual([])

    purge = () => tenant.purgeStorage()
    await enqueue(tenant)
    await tenant.alarm()
    expect(tables(harness)).toEqual([])
    expect(logged("hera.operations.retrying")).toEqual([])
    expect(logged("hera.alarm.defect")).toEqual([])
  })

  // admits: integration: an object created before these tables fails its alarm or its first enqueue; only a wake over stored state shows it
  it("an object from before these tables gains them on wake", async () => {
    const { harness, make, tenant } = setup({ remove: removal(() => "done") })
    await tenant.runWithTenantCtx(tenant.db.exec("INSERT INTO orgs (id) VALUES ('a')"))
    harness.sqliteDb.exec("DROP TABLE _hera_operations; DROP TABLE _hera_operation_memos; DROP TABLE _hera_operations_seq")
    const woken = make()
    expect(woken.getNextCompositeAlarmAt()).toBeNull()
    await enqueue(woken)
    await woken.alarm()
    expect(woken.operations.getOperationResult("remove", "o1")).toEqual({ status: "completed", result: "done" })
  })
})

const typed = { count: HeraOperation.define({ payload: Payload, result: Schema.Number, run: (payload) => payload.org.length }) }
const readCount = (operations: HeraOperations<typeof typed>) => operations.getOperationResult("count", "o1")
expectTypeOf(readCount).returns.toEqualTypeOf<HeraOperationResult<number>>()
