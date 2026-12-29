import * as Effect from "effect/Effect"
import { describe, expect, it } from "vitest"
import type { HeraError } from "../src/core/errors/index.js"
import { liftCallbackResult } from "../src/core/fn/callback-result.js"
import { defineDoor, queueDoor } from "../src/server/v1/index.js"
import { rig } from "./agent-telemetry-helpers.js"
import { rpcPromise } from "./fixtures/rpc-promise.js"

describe("a callback that answers a Workers RPC promise", () => {
  // admits: algorithmic: the branch order decides whether an RPC proxy, which passes `Effect.isEffect`, is awaited or run
  it("is lifted as the promise it is, resolved or rejected", async () => {
    expect(Effect.isEffect(rpcPromise(Promise.resolve(1)))).toBe(true)
    expect(await Effect.runPromise(liftCallbackResult(rpcPromise(Promise.resolve(1))))).toBe(1)
    const down = new Error("down")
    expect(await Effect.runPromise(Effect.flip(liftCallbackResult(rpcPromise(Promise.reject(down)))))).toBe(down)
  })

  // admits: integration: a queue door whose decode answers an RPC proxy ran it as an Effect, so the handler never saw the message
  it("reaches a queue door's handler as the value decode answered", async () => {
    const bodies: Array<unknown> = []
    const settled: Array<string> = []
    const consume = queueDoor({
      door: defineDoor({ door: "rpc-decoded", exposure: "queue", via: "queue:pull", accepts: [] }),
      decode: (): Promise<string> => rpcPromise(Promise.resolve("decoded")),
      handle: (message): Effect.Effect<void, HeraError> =>
        Effect.promise(async () => void bodies.push(await message.body)),
    })
    await consume(
      {
        queue: "events",
        messages: [{ id: "m_1", timestamp: new Date(1_700_000_000_000), attempts: 1, body: "raw" }],
        ackAll: () => void settled.push("ack"),
        retryAll: () => void settled.push("retry"),
      },
      {}
    )
    expect({ bodies, settled }).toEqual({ bodies: ["decoded"], settled: ["ack"] })
  })

  // admits: integration: an RPC rejection passed the `instanceof Promise` guard and escaped as an unhandled rejection
  it("has its rejection contained when onExport answers it", async () => {
    const unhandled: Array<unknown> = []
    const onUnhandled = (reason: unknown) => void unhandled.push(reason)
    process.on("unhandledRejection", onUnhandled)
    try {
      const r = rig({ onExport: () => rpcPromise(Promise.reject(new Error("reporter down"))) })
      await r.telemetry.context.startSpan({ name: "pi.ai.request", attributes: { provider: "g", model: "m", api: "a" } }, async () => {})
      await r.telemetry.flush()
      await new Promise((resolve) => setTimeout(resolve, 10))
      expect(unhandled).toEqual([])
    } finally {
      process.off("unhandledRejection", onUnhandled)
    }
  })
})
