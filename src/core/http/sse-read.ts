import * as Schema from "effect/Schema"
import { ErrorSlug } from "../schema/index.js"

export interface HeraSseReadOptions {
  /**
   * The most bytes held for one event: its `data:` lines so far plus the line being read, field
   * names included and line ends not. A positive safe integer.
   */
  readonly maxFrameBytes: number
  /** The most bytes read from the body over the whole stream. A positive safe integer. */
  readonly maxBytes: number
  /**
   * The payload that ends the stream, such as `[DONE]`. It is not yielded, nothing after it is
   * read, and a body that ends without it fails with `Incomplete`.
   */
  readonly sentinel?: string | undefined
  /** Aborting it cancels the body and fails the read with `signal.reason`. */
  readonly signal?: AbortSignal | undefined
}

export const HeraSseReadErrorReasonSchema = Schema.Literals([
  "FrameTooLarge",
  "BodyTooLarge",
  "Incomplete",
  "ReadFailed",
])
export type HeraSseReadErrorReason = typeof HeraSseReadErrorReasonSchema.Type

const FAILURES: Readonly<Record<HeraSseReadErrorReason, { readonly slug: string; readonly message: string }>> = {
  FrameTooLarge: { slug: "sse-frame-too-large", message: "Event stream frame is over maxFrameBytes" },
  BodyTooLarge: { slug: "sse-body-too-large", message: "Event stream body is over maxBytes" },
  Incomplete: { slug: "sse-incomplete", message: "Event stream ended early" },
  ReadFailed: { slug: "sse-read-failed", message: "Event stream read failed" },
}

/**
 * Why `HeraHttp.sseRead` stopped. It holds nothing the upstream sent: a failed read keeps only the
 * `name` of what was thrown, since a transport's message can quote the body.
 */
export class HeraSseReadError extends Schema.TaggedError<HeraSseReadError>()("HeraSseReadError", {
  reason: HeraSseReadErrorReasonSchema,
  slug: ErrorSlug,
  errorName: Schema.optional(Schema.String),
}) {
  override get message(): string {
    return FAILURES[this.reason].message
  }
}

function failure(reason: HeraSseReadErrorReason, errorName?: string): HeraSseReadError {
  return new HeraSseReadError({
    reason,
    slug: ErrorSlug.make(FAILURES[reason].slug),
    ...(errorName === undefined ? {} : { errorName }),
  })
}

const LF = 0x0a
const CR = 0x0d
const BOM = "\uFEFF"

/** The value of a `data` line without the one space the format allows after the colon, else `undefined`. */
function dataValue(line: string): string | undefined {
  if (line === "data") return ""
  if (!line.startsWith("data:")) return undefined
  return line.slice(line.startsWith("data: ") ? 6 : 5)
}

/**
 * Splits bytes into events. CR and LF never occur inside a UTF-8 sequence, so lines are cut on raw
 * bytes and decoded whole: a chunk may end anywhere.
 */
class SseEventParser {
  // Each line is decoded alone, and only the stream's first may carry a BOM to drop.
  private readonly decoder = new TextDecoder("utf-8", { fatal: false, ignoreBOM: true })
  private line = new Uint8Array(256)
  private lineBytes = 0
  private data: Array<string> = []
  private dataBytes = 0
  private firstLine = true
  /** The last byte seen was a CR that ended a line, so an LF right after it belongs to that end. */
  private afterCr = false

  constructor(private readonly maxFrameBytes: number) {}

  /** Whether the bytes so far stop inside a line or before the blank line that sends an event. */
  get midEvent(): boolean {
    return this.lineBytes > 0 || this.data.length > 0
  }

  /** The payload of each event `chunk` completes. */
  *push(chunk: Uint8Array): Generator<string> {
    let start = 0
    for (let at = 0; at < chunk.byteLength; at++) {
      const byte = chunk[at]
      if (byte !== LF && byte !== CR) continue
      const endsCrLf = byte === LF && this.afterCr && at === start
      if (!endsCrLf) {
        this.append(chunk.subarray(start, at))
        const payload = this.endLine()
        if (payload !== undefined) yield payload
      }
      this.afterCr = byte === CR
      start = at + 1
    }
    this.append(chunk.subarray(start))
  }

  private append(bytes: Uint8Array): void {
    if (bytes.byteLength === 0) return
    this.afterCr = false
    const size = this.lineBytes + bytes.byteLength
    if (this.dataBytes + size > this.maxFrameBytes) throw failure("FrameTooLarge")
    if (size > this.line.byteLength) {
      const grown = new Uint8Array(Math.max(size, this.line.byteLength * 2))
      grown.set(this.line.subarray(0, this.lineBytes))
      this.line = grown
    }
    this.line.set(bytes, this.lineBytes)
    this.lineBytes = size
  }

  /** Ends the current line; a blank one answers the event's payload when it has `data:` lines. */
  private endLine(): string | undefined {
    const size = this.lineBytes
    let line = this.decoder.decode(this.line.subarray(0, size))
    this.lineBytes = 0
    if (this.firstLine && line.startsWith(BOM)) line = line.slice(1)
    this.firstLine = false
    if (line === "") {
      const payload = this.data.length === 0 ? undefined : this.data.join("\n")
      this.data = []
      this.dataBytes = 0
      return payload
    }
    const value = dataValue(line)
    if (value !== undefined) {
      this.data.push(value)
      this.dataBytes += size
    }
    return undefined
  }
}

async function* readEvents(
  body: ReadableStream<Uint8Array> | null,
  options: HeraSseReadOptions
): AsyncGenerator<string, void, undefined> {
  const { maxFrameBytes, maxBytes, sentinel, signal } = options
  if (body === null) {
    signal?.throwIfAborted()
    if (sentinel !== undefined) throw failure("Incomplete")
    return
  }
  const parser = new SseEventParser(maxFrameBytes)
  const reader = body.getReader()
  let total = 0
  let ended = false
  // Not awaited: an upstream whose cancel never settles must not hold the caller.
  const cancel = () => void reader.cancel(signal?.reason).catch(() => {})
  signal?.addEventListener("abort", cancel, { once: true })
  try {
    signal?.throwIfAborted()
    for (;;) {
      let next: Awaited<ReturnType<typeof reader.read>>
      try {
        next = await reader.read()
      } catch (cause) {
        // workerd rejects the read an abort cancels; Node resolves it as done.
        signal?.throwIfAborted()
        throw failure("ReadFailed", cause instanceof Error ? cause.name : undefined)
      }
      signal?.throwIfAborted()
      if (next.done) {
        ended = true
        if (sentinel !== undefined || parser.midEvent) throw failure("Incomplete")
        return
      }
      const room = maxBytes - total
      total += next.value.byteLength
      for (const payload of parser.push(next.value.subarray(0, room))) {
        if (payload === sentinel) return
        yield payload
        signal?.throwIfAborted()
      }
      if (total > maxBytes) throw failure("BodyTooLarge")
    }
  } finally {
    signal?.removeEventListener("abort", cancel)
    if (!ended) cancel()
    reader.releaseLock()
  }
}

function assertCap(value: number, name: string): void {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new RangeError(`HeraHttp.sseRead: ${name} must be a positive safe integer`)
  }
}

/**
 * The `data:` payload of each event in a `text/event-stream` body, in order, as text. An event's
 * `data:` lines are joined with LF; comments and other fields are skipped; lines end with CRLF, LF
 * or CR. Reading starts with the iteration, and leaving it early cancels the body.
 *
 * Fails with a `HeraSseReadError`: `FrameTooLarge` and `BodyTooLarge` at the caps, `Incomplete`
 * when the body ends before `sentinel` or part-way through an event, `ReadFailed` when the body
 * itself fails. An abort fails with `signal.reason`. The response's status and `content-type` are
 * the caller's to check. A cap that is not a positive safe integer throws a `RangeError`.
 */
export function sseRead(response: Pick<Response, "body">, options: HeraSseReadOptions): AsyncIterable<string> {
  assertCap(options.maxFrameBytes, "maxFrameBytes")
  assertCap(options.maxBytes, "maxBytes")
  return readEvents(response.body, options)
}
