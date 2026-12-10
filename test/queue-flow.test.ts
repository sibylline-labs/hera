import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { readEventDescriptors } from "@sibylline-labs/pragma/static"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import { describe, expect, it } from "vitest"
import { Hera } from "../src/index"

// The flows below are real, type-checked Hera calls; the static-reader test reads this very file.
const jobsOut = Hera.defineEventProducer({ queue: "jobs", emits: ["job.queued@1", "job.cancelled@1"] })
const jobsIn = Hera.defineEventConsumer({
  queue: "jobs",
  consumes: ["job.queued@1"],
  dead_letter_queue: "jobs-dlq",
  role: "handle",
})
const busIn = Hera.defineEventConsumer({ from: "srn:service:bus", consumes: ["ask"], subjects: ["ask:id"], role: "relay" })

const producer = Hera.queueProducer(jobsOut)
const consumer = Hera.queueConsumer({
  name: "jobs-consumer",
  flow: jobsIn,
  handler: () => Effect.void,
})

describe("queue event flows", () => {
  // admits: integration: Hera's descriptors are read by pragma's static reader with no pragma comments
  it("emits descriptors pragma reads statically", () => {
    const self = fileURLToPath(import.meta.url)
    const read = readEventDescriptors(readFileSync(self, "utf8"), "test/queue-flow.test.ts")
    expect(read.errors).toEqual([])
    expect(read.descriptors.map((d) => [d.symbol, d.direction, d.transport, d.kinds, d.role, d.dead_letter_queue])).toEqual([
      ["jobsOut", "emit", { queue: "srn:resource:cloudflare/queue/jobs" }, ["job.queued@1", "job.cancelled@1"], null, null],
      ["jobsIn", "consume", { queue: "srn:resource:cloudflare/queue/jobs" }, ["job.queued@1"], "handle", "srn:resource:cloudflare/queue/jobs-dlq"],
      ["busIn", "consume", { service: "srn:service:bus" }, ["ask"], "relay", null],
    ])
  })

  // admits: boundary-io: a typed producer sends declared kinds and refuses an undeclared kind before sending
  it("sends only declared kinds", async () => {
    const sent: Array<unknown> = []
    const queue = { send: async (body: { id: string }) => void sent.push(body) }
    await Effect.runPromise(producer.send(queue, "job.queued@1", { id: "a" }))
    expect(sent).toEqual([{ id: "a" }])

    // @ts-expect-error a kind the flow does not declare does not type-check
    const refused = await Effect.runPromiseExit(producer.send(queue, "job.unknown@1", { id: "b" }))
    expect(Exit.isFailure(refused) && refused.cause.toString()).toContain("Bad request")
    expect(sent).toEqual([{ id: "a" }])

    const broken = { send: async () => Promise.reject(new Error("queue down")) }
    const failed = await Effect.runPromiseExit(producer.send(broken, "job.cancelled@1", {}))
    expect(Exit.isFailure(failed) && failed.cause.toString()).toContain("Internal server error")
  })

  // admits: boundary-io: the consumer handler carries its declared flow and still settles batches
  it("carries the consumer flow on the handler", async () => {
    expect(consumer.flow).toBe(jobsIn)
    expect(busIn.consumes).toEqual(["ask"])
    const settled: Array<string> = []
    await consumer(
      { queue: "jobs", messages: [], ackAll: () => void settled.push("ack"), retryAll: () => void settled.push("retry") },
      {}
    )
    expect(settled).toEqual(["ack"])
  })
})
