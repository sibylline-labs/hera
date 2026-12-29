import * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"
import { describe, expect, it } from "vitest"
import {
  createHeraLogger,
  Hera,
  HeraCtx,
  HeraError,
  type HeraQueueSettleableBatch,
  type LogEntry,
} from "../src/index"

const Event = Schema.Struct({ id: Schema.String, org: Schema.String })
const REQ_A = "req_01JAW4B8X7H2M9Q5R8T3V6Y1Z0"
const retryable = HeraError.serviceUnavailable("R2 down", { fields: { retryable: true } })

interface FakeMessage {
  readonly body: unknown
  readonly attempts?: number
  readonly throwOn?: "ack" | "retry"
}

/** A batch that records each message's settlement, keyed by message id, in call order. */
function fakeBatch(messages: ReadonlyArray<FakeMessage>) {
  const calls: Array<string> = []
  const settle = (id: string, call: string, throwOn: string | undefined) => {
    if (throwOn !== undefined && call.startsWith(throwOn)) throw new Error("binding gone")
    calls.push(`${id} ${call}`)
  }
  const batch: HeraQueueSettleableBatch = {
    queue: "events-dev",
    messages: messages.map(({ body, attempts = 1, throwOn }, i) => ({
      id: `m${i}`,
      timestamp: new Date(1_700_000_000_000),
      attempts,
      body,
      ack: () => settle(`m${i}`, "ack", throwOn),
      retry: (options) => settle(`m${i}`, options === undefined ? "retry" : `retry ${options.delaySeconds}`, throwOn),
    })),
    ackAll: () => void calls.push("ackAll"),
    retryAll: () => void calls.push("retryAll"),
  }
  return { batch, calls }
}

function capturingLogger(throwOnWrite = false) {
  const lines: Array<LogEntry> = []
  const logger = createHeraLogger({
    service: "events",
    sink: (_line, entry) => {
      if (throwOnWrite) throw new Error("sink down")
      lines.push(entry)
    },
  })
  return { logger, lines, slugs: () => lines.map((l) => [l.level, l.msg, l["messageIds"] ?? l["messageId"]]) }
}

const event = (id: string, org = "a") => ({ body: { id, org } })

describe('Hera.queueConsumer({ settle: "message" })', () => {
  // admits: integration: decode, runner and settlement over one mixed batch; a success, a retryable
  // failure, a plain failure, a defect and a bad body must each decide only their own message.
  it("settles each message from its own exit", async () => {
    const { logger, lines, slugs } = capturingLogger()
    const consume = Hera.queueConsumer({
      name: "Events.handle",
      schema: Event,
      logger,
      settle: "message",
      onInvalid: () => Effect.void,
      handler: (message) => {
        switch (message.body.id) {
          case "busy":
            return Effect.fail(retryable)
          case "refused":
            return Effect.fail(HeraError.badRequest("no"))
          case "defect":
            throw new TypeError("leaky detail 42")
          case "interrupt":
            return Effect.interrupt
          default:
            return Effect.void
        }
      },
    })
    const { batch, calls } = fakeBatch([
      event("defect"), event("ok"), event("busy"), { body: { id: "secret-xyz" } }, event("refused"), event("interrupt"), event("ok"),
    ])
    await consume(batch, {})

    expect(calls).toEqual(["m0 retry", "m1 ack", "m2 retry 30", "m3 ack", "m4 retry", "m5 retry", "m6 ack"])
    expect(slugs()).toEqual([
      ["error", "hera.queue.message_defect", ["m0"]],
      ["warn", "hera.queue.message_retry", ["m2"]],
      ["error", "hera.queue.message_invalid", "m3"],
      ["error", "hera.queue.message_failed", ["m4"]],
      ["error", "hera.queue.message_defect", ["m5"]],
    ])
    expect(lines.map((l) => l["defect"] ?? l["code"])).toEqual([
      "TypeError", "service_unavailable", undefined, "bad_request", "Interrupt",
    ])
    expect(JSON.stringify(lines)).not.toMatch(/leaky detail 42|secret-xyz/)
  })

  // admits: integration: an undecodable message with nobody to take it must reach the dead-letter
  // queue, and one whose onInvalid fails must not be acked.
  it("retries an undecodable message unless onInvalid succeeds", async () => {
    const run = async (onInvalid?: () => Effect.Effect<void, HeraError>) => {
      const { logger, slugs } = capturingLogger()
      const consume = Hera.queueConsumer({
        name: "q", schema: Event, logger, settle: "message", onInvalid, handler: () => Effect.void,
      })
      const { batch, calls } = fakeBatch([{ body: 7 }, event("ok")])
      await consume(batch, {})
      return { calls, slugs: slugs().map(([, msg]) => msg) }
    }
    expect(await run()).toEqual({ calls: ["m0 retry", "m1 ack"], slugs: ["hera.queue.message_invalid"] })
    expect(await run(() => Effect.fail(retryable))).toEqual({
      calls: ["m0 retry 30", "m1 ack"],
      slugs: ["hera.queue.message_invalid", "hera.queue.message_retry"],
    })
  })

  // admits: integration: endings `Effect.exit` cannot catch, because they end the fiber or break the
  // reading of the exit; each once stopped every message behind it. The casts stand for untyped code.
  it.each([
    ["interrupts its own fiber", () => Effect.withFiber((fiber) => Effect.sync(() => fiber.interruptUnsafe()).pipe(Effect.andThen(Effect.never)))],
    ["returns no Effect", () => undefined as unknown as Effect.Effect<void>],
    ["returns a Promise", () => Promise.resolve() as unknown as Effect.Effect<void>],
    ["yields a non-Effect later", () => Effect.flatMap(Effect.void, () => null as unknown as Effect.Effect<void>)],
    ["fails with null", () => Effect.fail(null as unknown as HeraError)],
    ["dies with a hostile tag", () => Effect.die(Object.defineProperty({}, "_tag", { get: () => { throw new Error("x") } }))],
  ] as ReadonlyArray<[string, () => Effect.Effect<void, HeraError>]>)("a handler that %s decides only its own message", async (_name, bad) => {
    const { logger, slugs } = capturingLogger()
    const consume = Hera.queueConsumer({
      name: "q", logger, settle: "message",
      handler: (message) => (message.body === "bad" ? bad() : Effect.void),
    })
    const { batch, calls } = fakeBatch([{ body: "ok" }, { body: "bad" }, { body: "ok" }])
    await consume(batch, {})
    expect(calls).toEqual(["m0 ack", "m1 retry", "m2 ack"])
    expect(slugs()).toEqual([["error", "hera.queue.message_defect", ["m1"]]])
  })

  // admits: integration: workerd acks what a resolved handler left unsettled, so a run that ends before
  // reaching a message must retry it.
  it("retries every message the run never reached", async () => {
    const { logger, slugs } = capturingLogger()
    let provided = 0
    const consume = Hera.queueConsumer({
      name: "q",
      logger,
      settle: "message",
      telemetry: {
        service: "q",
        configured: true,
        begin: () => ({
          sampled: false,
          // The first effect it runs is the batch; the later ones are log writes.
          provide: (effect) => (provided++ === 0 ? Effect.die(new TypeError("tracer down")) : effect),
          end: () => undefined,
        }),
      },
      handler: () => Effect.void,
    })
    const { batch, calls } = fakeBatch([{ body: 1 }, { body: 2 }])
    await consume(batch, {}, { waitUntil: () => undefined })
    expect(calls).toEqual(["m0 retry", "m1 retry"])
    expect(slugs()).toEqual([["error", "hera.queue.message_defect", ["m0", "m1"]]])
  })

  // admits: algorithmic: the delay function's branches (value, throw, non-number) and the precedence of
  // retryAfter; a 0 from a bad function would hot-loop the queue.
  it("takes the delay from retryAfter, then the delay function, then the default", async () => {
    const run = async (delay: (attempts: number) => number, error = retryable) => {
      const consume = Hera.queueConsumer({
        name: "q", logger: capturingLogger().logger, settle: "message", retryDelaySeconds: delay,
        handler: () => Effect.fail(error),
      })
      const { batch, calls } = fakeBatch([{ body: 1 }, { body: 1, attempts: 4 }])
      await consume(batch, {})
      return calls
    }
    const doubling = (attempts: number) => 30 * 2 ** (attempts - 1)
    expect(await run(doubling)).toEqual(["m0 retry 30", "m1 retry 240"])
    expect(await run(() => Number.NaN)).toEqual(["m0 retry 30", "m1 retry 30"])
    expect(await run((attempts) => (attempts === 1 ? -5 : 10 ** 9))).toEqual(["m0 retry 0", "m1 retry 86400"])
    expect(await run(() => { throw new Error("x") })).toEqual(["m0 retry 30", "m1 retry 30"])
    const after = HeraError.serviceUnavailable("down", { retryAfter: 120, fields: { retryable: true } })
    expect(await run(doubling, after)).toEqual(["m0 retry 120", "m1 retry 120"])
  })

  // admits: integration: a retry() that throws leaves its message to be acked by the resolve; only
  // the whole-batch retry, or a rejection when that throws too, gets it redelivered.
  it("falls back to retryAll when a retry throws, and rejects when that throws too", async () => {
    const { logger, slugs } = capturingLogger()
    const consume = Hera.queueConsumer({
      name: "q", logger, settle: "message",
      handler: (message) => (message.body === "bad" ? Effect.fail(retryable) : Effect.void),
    })
    const first = fakeBatch([{ body: "bad", throwOn: "retry" }, { body: "ok" }])
    await consume(first.batch, {})
    expect(first.calls).toEqual(["m1 ack", "retryAll"])
    expect(slugs().at(-1)).toEqual(["error", "hera.queue.settle_failed", ["m0"]])

    const second = fakeBatch([{ body: "bad", throwOn: "retry" }])
    const broken = { ...second.batch, retryAll: () => { throw new Error("binding gone") } }
    await expect(consume(broken, {})).rejects.toThrow("binding gone")

    // A failed ack needs no net: resolving acks it.
    const third = fakeBatch([{ body: "ok", throwOn: "ack" }, { body: "ok" }])
    await consume(third.batch, {})
    expect(third.calls).toEqual(["m1 ack"])
  })

  // admits: integration: a throwing log sink, or a custom logger that throws when called, between two
  // units must not decide the second one.
  it("settles every message when the logger throws", async () => {
    const throwing = () => { throw new Error("logger down") }
    const { logger } = capturingLogger(true)
    for (const broken of [logger, { ...logger, warn: throwing, error: throwing }]) {
      const consume = Hera.queueConsumer({
        name: "q", logger: broken, settle: "message",
        handler: (message) => (message.body === "bad" ? Effect.die("x") : Effect.void),
      })
      const { batch, calls } = fakeBatch([{ body: "bad" }, { body: "ok" }])
      await consume(batch, {})
      expect(calls).toEqual(["m0 retry", "m1 ack"])
    }
  })
})

describe('Hera.queueConsumer({ settle: "group" })', () => {
  // admits: integration: grouping, order and settlement across units; a failed group must not retry
  // the messages of one that landed, and each message is delayed by its own attempts.
  it("runs the handler once per key and settles each group by itself", async () => {
    const { logger, lines, slugs } = capturingLogger()
    const seen: Array<unknown> = []
    const consume = Hera.queueConsumer({
      name: "Events.archive",
      schema: Event,
      logger,
      settle: "group",
      groupBy: (message) => {
        if (message.body.org === "throws") throw new RangeError("no key")
        return `secret-key-${message.body.org}`
      },
      retryDelaySeconds: (attempts) => attempts * 10,
      onInvalid: () => Effect.void,
      handler: (group) => {
        seen.push([group.queue, group.key, group.messages.map((m) => m.body.id)])
        return group.key.endsWith("b") ? Effect.fail(retryable) : Effect.void
      },
    })
    const { batch, calls } = fakeBatch([
      event("1", "a"), { ...event("2", "b"), attempts: 3 }, { body: "malformed" }, event("3", "a"), event("4", "throws"), event("5", "b"),
    ])
    await consume(batch, {})

    expect(seen).toEqual([
      ["events-dev", "secret-key-a", ["1", "3"]],
      ["events-dev", "secret-key-b", ["2", "5"]],
    ])
    expect(calls).toEqual(["m0 ack", "m3 ack", "m1 retry 30", "m5 retry 10", "m2 ack", "m4 retry"])
    expect(slugs()).toEqual([
      ["warn", "hera.queue.message_retry", ["m1", "m5"]],
      ["error", "hera.queue.message_invalid", "m2"],
      ["error", "hera.queue.message_defect", ["m4"]],
    ])
    expect(lines[0]).toMatchObject({ attempts: 3, delaySeconds: 30, code: "service_unavailable" })
    expect(JSON.stringify(lines)).not.toContain("secret-key")
  })

  // admits: integration: the producer's request id crossing the queue into each unit's HeraCtx.
  it("gives each unit the request id its messages share", async () => {
    const seen = new Map<string, string>()
    const consume = Hera.queueConsumer({
      name: "q",
      schema: Event,
      settle: "group",
      groupBy: (message) => message.body.org,
      handler: (group) =>
        Effect.gen(function* () {
          seen.set(group.key, (yield* HeraCtx).requestId)
        }),
    })
    const traced = (id: string, org: string) => ({
      body: { __heraTrace: { v: 1, requestId: REQ_A }, payload: { id, org } },
    })
    await consume(fakeBatch([traced("1", "a"), traced("2", "a"), traced("3", "b"), event("4", "b"), event("5", "c")]).batch, {})
    expect(seen.get("a")).toBe(REQ_A)
    expect([...seen.keys()]).toEqual(["a", "b", "c"])
  })
})
