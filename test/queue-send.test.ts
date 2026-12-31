import * as Cause from "effect/Cause"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Schema from "effect/Schema"
import { describe, expect, it } from "vitest"
import { Hera, type HeraError, type HeraQueueSendOptions } from "../src/index"
import { decodeQueueMessage } from "../src/server/queue/decode"

const Note = Schema.Struct({ id: Schema.String, text: Schema.String })
const MARKER = "s3cret-body-text"

interface Sent {
  readonly body: unknown
  readonly options: QueueSendOptions | undefined
}

const fakeQueue = (sent: Array<Sent>) => ({
  send: async (body: unknown, options?: QueueSendOptions) => void sent.push({ body, options }),
})

/** Sends `body` past the type check and answers the failure, if any. */
async function send(
  body: unknown,
  options?: HeraQueueSendOptions,
  queue?: { send(body: unknown): Promise<void> }
): Promise<{ readonly sent: Array<Sent>; readonly error: HeraError | undefined }> {
  const sent: Array<Sent> = []
  const exit = await Effect.runPromiseExit(Hera.queueSend(queue ?? fakeQueue(sent), Note, body as never, options))
  return { sent, error: Exit.isFailure(exit) ? (Cause.squash(exit.cause) as HeraError) : undefined }
}

/** Everything a logger or a problem+json reply could read off the error. */
const spelled = (error: HeraError | undefined): string =>
  JSON.stringify([error, error?.message, error?.issues, error?.fields, error?.cause])

describe("Hera.queueSend", () => {
  // admits: boundary-io: a body the consumer would refuse is refused before the broker write
  it("sends nothing for a body the schema or JSON refuses", async () => {
    const cyclic: Record<string, unknown> = {}
    cyclic["self"] = cyclic
    const bodies = [{ id: 1, text: MARKER }, { id: "a", text: "b", [MARKER]: true }, cyclic, { id: 1n }, undefined]
    for (const body of bodies) {
      const { sent, error } = await send(body)
      expect(sent).toEqual([])
      expect(error?.code).toBe("invalid_request")
      expect(spelled(error)).not.toContain(MARKER)
    }
  })

  // admits: algorithmic: the limit counts UTF-8 bytes plus metadata, envelope included
  it("refuses a body over the message limit by its bytes", async () => {
    // {"id":"a","text":""} is 20 bytes; 127,900 + 100 metadata is the limit.
    const fits = { id: "a", text: "é".repeat((127_900 - 20) / 2) }
    expect((await send(fits)).sent).toEqual([{ body: fits, options: { contentType: "json" } }])

    const over = await send({ id: "a", text: `${fits.text}x` })
    expect(over.sent).toEqual([])
    expect(over.error?.code).toBe("payload_too_large")
    expect(over.error?.fields).toEqual({ bytes: 128_001, limit: 128_000 })
    expect(spelled(over.error)).not.toContain("é")

    // The same body no longer fits once the trace envelope is around it.
    const sent: Array<Sent> = []
    const wrapped = await Effect.runPromiseExit(
      Hera.queueSend(fakeQueue(sent), Note, fits, { trace: true }).pipe(Effect.withSpan("producer"))
    )
    expect(sent).toEqual([])
    expect(Exit.isFailure(wrapped) && (Cause.squash(wrapped.cause) as HeraError).code).toBe("payload_too_large")
  })

  // admits: boundary-io: a failing binding answers one retryable code and leaks nothing it was given
  it("answers a failed send with a retryable 503", async () => {
    const broken = { send: async (body: unknown) => Promise.reject(new TypeError(JSON.stringify(body))) }
    const { error } = await send({ id: "a", text: MARKER }, undefined, broken)
    expect([error?.code, error?.status, error?.retryAfter]).toEqual(["service_unavailable", 503, 30])
    expect(error?.cause).toEqual({ name: "TypeError" })
    expect(spelled(error)).not.toContain(MARKER)
  })

  // admits: integration: the envelope a traced send writes is the one the consumer unwraps
  it("carries the producer's trace to the consumer", async () => {
    const sent: Array<Sent> = []
    await Effect.runPromise(
      Hera.queueSend(fakeQueue(sent), Note, { id: "a", text: "b" }, { trace: true, delaySeconds: 5 }).pipe(
        Effect.withSpan("producer")
      )
    )
    expect(sent[0]?.options).toEqual({ contentType: "json", delaySeconds: 5 })
    const read = decodeQueueMessage(Note, { id: "m", timestamp: new Date(0), attempts: 1, body: sent[0]?.body })
    expect(read.valid).toBe(true)
    expect(read.message.body).toEqual({ id: "a", text: "b" })
    expect(read.message.traceparent).toMatch(/^00-[0-9a-f]{32}-[0-9a-f]{16}-0[01]$/)
  })
})
