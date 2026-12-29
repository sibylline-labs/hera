import { describe, expect, it } from "vitest"
import { HeraHttp, type HeraSseReadOptions } from "../src/index"

const encoder = new TextEncoder()
const bytes = (piece: string | Uint8Array) => (typeof piece === "string" ? encoder.encode(piece) : piece)

/** A body that sends `pieces`, then closes, fails with `fail`, or stays open; `state` is how it was cancelled. */
function upstream(pieces: ReadonlyArray<string | Uint8Array>, end: "close" | "open" | { fail: unknown } = "close") {
  const state = { cancelled: false, reason: undefined as unknown }
  const queue = pieces.map(bytes)
  const body = new ReadableStream<Uint8Array>(
    {
      pull(controller) {
        const piece = queue.shift()
        if (piece !== undefined) return controller.enqueue(piece)
        if (end === "close") return controller.close()
        if (end !== "open") return controller.error(end.fail)
        return new Promise<void>(() => {})
      },
      cancel(reason) {
        state.cancelled = true
        state.reason = reason
        // An upstream that never settles its cancel: the reader must not wait for it.
        return new Promise<void>(() => {})
      },
    },
    { highWaterMark: 0 }
  )
  return { response: new Response(body), state }
}

const CAPS = { maxFrameBytes: 64, maxBytes: 4096 }

/** What a read yielded, and what it threw. */
async function drain(response: Response, options: Partial<HeraSseReadOptions> = {}) {
  const events: Array<string> = []
  try {
    for await (const data of HeraHttp.sseRead(response, { ...CAPS, ...options })) events.push(data)
  } catch (error) {
    return { events, error }
  }
  return { events, error: undefined }
}

const read = (pieces: ReadonlyArray<string | Uint8Array>, options?: Partial<HeraSseReadOptions>) =>
  drain(upstream(pieces).response, options)

describe("HeraHttp.sseRead — a Server-Sent Events response reader", () => {
  // admits: boundary-io: a chunk that ends inside a UTF-8 sequence, a CRLF pair, a field name or a
  // blank line mis-frames the event; every split is a runtime shape.
  it("reads the same events wherever the body is split, with CRLF, LF and CR line ends", async () => {
    const body = bytes("\uFEFFdata: ☃😀\r\n\r\n: ping\n\ndata: two\ndata:\uFEFFlines\n\nid: 7\rdata: cr\n\uFEFFdata: no\r\rdata: last\r\n\r\n")
    const expected = { events: ["☃😀", "two\n\uFEFFlines", "cr", "last"], error: undefined }

    for (let at = 0; at <= body.byteLength; at++) {
      expect(await read([body.slice(0, at), body.slice(at)]), `split at ${at}`).toEqual(expected)
    }
    expect(await read(Array.from(body, (byte) => Uint8Array.of(byte)))).toEqual(expected)
  })

  // admits: algorithmic: a field whose name only starts with `data`, a second leading space, or an
  // empty `data` line read as something else.
  it("yields only data fields, less one leading space", async () => {
    const { events } = await read(["event: x\ndatas: no\ndata:  two spaces\nretry: 5\n\n", "id: 1\n\n", "data\n\n", "data:\ndata:\n\n"])
    expect(events).toEqual([" two spaces", "", "\n"])
  })

  // admits: algorithmic: a cap counted in UTF-16 units, reset per line, or checked only once a line
  // ends lets an upstream grow the buffer.
  it("fails a frame over maxFrameBytes, counted in bytes, and yields the events before it", async () => {
    const tooLarge = { _tag: "HeraSseReadError", reason: "FrameTooLarge", slug: "sse-frame-too-large" }
    const exact = `data: ${"☃".repeat(19)}a`
    expect(bytes(exact).byteLength).toBe(64)
    expect(await read([`${exact}\r`, "\n\r\n", `${exact}\n\n`])).toEqual({
      events: [exact.slice(6), exact.slice(6)],
      error: undefined,
    })

    const over = await read([`data: ok\n\ndata: ${"☃".repeat(20)}\n\n`])
    expect(over.events).toEqual(["ok"])
    expect(over.error).toMatchObject(tooLarge)
    // Never ends, as one line and as many: neither may wait for the end of the event.
    for (const piece of ["x".repeat(65), `data: ${"x".repeat(26)}\n`.repeat(3)]) {
      const { response, state } = upstream([piece], "open")
      expect((await drain(response)).error).toMatchObject(tooLarge)
      expect(state.cancelled).toBe(true)
    }
    // Lines that are not data are not held once they end.
    expect((await read([`: ${"x".repeat(60)}\n`.repeat(5), "data: ok\n\n"])).events).toEqual(["ok"])
  })

  // admits: algorithmic: small frames that never stop, or a total that depends on how the transport
  // cut the body.
  it("fails a body over maxBytes after the events that end inside it, however it is split", async () => {
    const body = "data: a\n\n".repeat(4)
    for (const pieces of [[body], body.split("")]) {
      const { response, state } = upstream(pieces, "open")
      const { events, error } = await drain(response, { maxBytes: 20 })
      expect(events).toEqual(["a", "a"])
      expect(error).toMatchObject({ reason: "BodyTooLarge", slug: "sse-body-too-large" })
      expect(state.cancelled).toBe(true)
    }
    expect(await read([body], { maxBytes: body.length })).toEqual({ events: ["a", "a", "a", "a"], error: undefined })
  })

  // admits: boundary-io: a dropped connection read as a complete answer.
  it("fails a body that ends before the sentinel or part-way through an event", async () => {
    const incomplete = { reason: "Incomplete", slug: "sse-incomplete" }
    const cut = await read(["data: one\n\n"], { sentinel: "[DONE]" })
    expect(cut.events).toEqual(["one"])
    expect(cut.error).toMatchObject(incomplete)
    // The sentinel's own event never ended.
    expect((await read(["data: [DONE]\n"], { sentinel: "[DONE]" })).error).toMatchObject(incomplete)
    expect((await drain(new Response(null), { sentinel: "[DONE]" })).error).toMatchObject(incomplete)

    for (const tail of ['data: {"n":', "data: 1\n", "data: 1\r"]) {
      const { events, error } = await read(["data: one\n\n", tail])
      expect(events).toEqual(["one"])
      expect(error).toMatchObject(incomplete)
    }
    expect(await read(["data: one\n\n", "id: 1\n"])).toEqual({ events: ["one"], error: undefined })
    expect(await drain(new Response(null))).toEqual({ events: [], error: undefined })
  })

  // admits: integration: an upstream held open after the stream is over, by the sentinel or by a
  // consumer that stops.
  it("stops and cancels the body at the sentinel and on an early exit", async () => {
    const done = upstream(["data: one\n\ndata: [DONE]\n\ndata: after\n\n"], "open")
    expect(await drain(done.response, { sentinel: "[DONE]" })).toEqual({ events: ["one"], error: undefined })
    expect(done.state.cancelled).toBe(true)

    const left = upstream(["data: one\n\ndata: two\n\n"], "open")
    for await (const data of HeraHttp.sseRead(left.response, CAPS)) {
      expect(data).toBe("one")
      break
    }
    expect(left.state.cancelled).toBe(true)
  })

  // admits: integration: an abort that waits for the next chunk, or that still yields what was
  // already buffered.
  it("cancels the body and throws the signal's reason when aborted", async () => {
    const reason = new DOMException("deadline", "TimeoutError")

    const waiting = new AbortController()
    const parked = upstream(["data: one\n\n"], "open")
    const pending = drain(parked.response, { signal: waiting.signal })
    setTimeout(() => waiting.abort(reason), 5)
    expect(await pending).toEqual({ events: ["one"], error: reason })
    expect(parked.state).toEqual({ cancelled: true, reason })

    const between = new AbortController()
    const buffered = upstream(["data: one\n\ndata: two\n\n"], "open")
    const seen: Array<string> = []
    await expect(async () => {
      for await (const data of HeraHttp.sseRead(buffered.response, { ...CAPS, signal: between.signal })) {
        seen.push(data)
        between.abort(reason)
      }
    }).rejects.toBe(reason)
    expect(seen).toEqual(["one"])
    expect(buffered.state).toEqual({ cancelled: true, reason })

    const already = upstream(["data: one\n\n"], "open")
    expect(await drain(already.response, { signal: AbortSignal.abort(reason) })).toEqual({ events: [], error: reason })
    expect(already.state.cancelled).toBe(true)
  })

  // admits: boundary-io: a transport error whose message quotes the body reaching a log through the
  // typed error.
  it("names a failed read's error without its text", async () => {
    const { response } = upstream(["data: one\n\n"], { fail: new TypeError('bad chunk "secret prompt"') })
    const { events, error } = await drain(response, { sentinel: "[DONE]" })
    expect(events).toEqual(["one"])
    expect(error).toMatchObject({ reason: "ReadFailed", slug: "sse-read-failed", errorName: "TypeError" })
    const { message, stack, cause } = error as Error
    expect(`${JSON.stringify(error)} ${message} ${stack} ${String(cause)}`).not.toContain("secret prompt")
  })

  // admits: algorithmic: `NaN` makes every `size > cap` check false, so the read is unbounded.
  it.each([0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY])("refuses a cap of %s", (cap) => {
    const { response } = upstream([])
    expect(() => HeraHttp.sseRead(response, { ...CAPS, maxFrameBytes: cap })).toThrow(RangeError)
    expect(() => HeraHttp.sseRead(response, { ...CAPS, maxBytes: cap })).toThrow(RangeError)
  })
})
