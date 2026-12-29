import * as Cause from "effect/Cause"
import * as Context from "effect/Context"
import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import * as References from "effect/References"
import * as Schema from "effect/Schema"
import { fn } from "../../../core/fn/index.js"
import { utf8Bytes } from "../outbox/send-chunks.js"
import { safeDefectFields } from "../../worker/defect.js"
import { makeInboundReader } from "./inbound.js"
import {
  HERA_SOCKET_ATTACHMENT_UNREADABLE,
  HERA_SOCKET_ERRORED,
  HERA_SOCKET_FRAME_REFUSED,
  HERA_SOCKET_HANDLER_FAILED,
  logSocket,
} from "./log.js"
import { answerClose, assertClose, closeQuietly, isOpen, sendText } from "./platform.js"
import { makeReplayLog, type ReplayPage } from "./replay-log.js"
import {
  type HeraDurableSocketInstance,
  HeraDurableSocketError,
  type HeraDurableSocketOptions,
  type HeraReplaySocketInstance,
  type HeraSocketAcceptOptions,
  type HeraSocketClosed,
  type HeraSocketConnection,
  type HeraSocketReplay,
  type HeraSocketReplayOptions,
} from "./types.js"

/**
 * `HeraDurableSocket.make`: the hibernating WebSockets of one Durable Object.
 *
 * Invariants:
 *  - Construction, connects and reads write no storage, and no alarm is ever armed. Only `publish` writes.
 *  - A socket is open when its `readyState` says so: the platform goes on listing one that is closing.
 *  - An attachment is decoded wherever a socket is met; one that does not decode ends its socket `1011`.
 *  - Nothing a client sent reaches a log line, a reply or a close reason.
 *  - A send, a broadcast, an accept and a replay each run in one turn, so no other event lands inside one.
 */

export const HERA_SOCKET_DEFAULT_MAX_FRAME_BYTES = 65_536
/** The platform's cap on each side of the edge pair. */
const AUTO_RESPONSE_MAX_BYTES = 2_048
const UNREADABLE = "unreadable attachment"

/** Keeps an effect with no asynchronous step in the turn it started in. */
const inOneTurn = <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
  Effect.updateContext(effect, Context.add(References.PreventSchedulerYield, true))

function assertOptions(options: HeraDurableSocketOptions<any, any, any>, maxFrameBytes: number): void {
  if (!Number.isSafeInteger(maxFrameBytes) || maxFrameBytes <= 0) {
    throw new RangeError("HeraDurableSocket: maxFrameBytes must be a positive safe integer")
  }
  const { autoResponse } = options
  if (autoResponse === undefined) return
  for (const text of [autoResponse.request, autoResponse.response]) {
    if (utf8Bytes(text) > AUTO_RESPONSE_MAX_BYTES) {
      throw new RangeError(`HeraDurableSocket: each side of autoResponse must be at most ${AUTO_RESPONSE_MAX_BYTES} bytes`)
    }
  }
}

/**
 * Builds the helper. Make one per object: `getWebSockets()` lists every socket the object holds, so
 * two helpers would each end the other's. For several kinds of socket, make the attachment a union.
 */
export function makeHeraDurableSocket<A, Frames = {}, R = never>(
  options: HeraDurableSocketOptions<A, Frames, R> & { readonly replay: HeraSocketReplayOptions }
): HeraReplaySocketInstance<A, R>
export function makeHeraDurableSocket<A, Frames = {}, R = never>(
  options: HeraDurableSocketOptions<A, Frames, R>
): HeraDurableSocketInstance<A, R>
export function makeHeraDurableSocket<A, Frames, R>(
  options: HeraDurableSocketOptions<A, Frames, R> & { readonly replay?: HeraSocketReplayOptions }
): HeraDurableSocketInstance<A, R> | HeraReplaySocketInstance<A, R> {
  const { ctx, autoResponse, refusal = "reply", discriminator = "type" } = options
  const maxFrameBytes = options.maxFrameBytes ?? HERA_SOCKET_DEFAULT_MAX_FRAME_BYTES
  assertOptions(options, maxFrameBytes)
  const read = makeInboundReader({ inbound: options.inbound, discriminator, maxFrameBytes })
  const log = options.replay === undefined ? undefined : makeReplayLog(options.replay)
  const codec = Schema.toCodecJson(options.attachment)
  const decode = Schema.decodeUnknownOption(codec)
  const encode = Schema.encodeSync(codec)
  let edgeSet = autoResponse === undefined

  const peek = (ws: WebSocket): Option.Option<A> => {
    try {
      return decode(ws.deserializeAttachment())
    } catch {
      return Option.none()
    }
  }

  /** Runs a platform call or an encoding whose error text may quote what it was given. */
  const refusing = (operation: string, reason: string, call: () => void): Effect.Effect<void, HeraDurableSocketError> =>
    Effect.try({ try: call, catch: () => new HeraDurableSocketError({ operation, reason }) })

  const attach = (operation: string, ws: WebSocket, attachment: A) =>
    refusing(operation, "The attachment failed its schema or is over the platform's size limit", () =>
      ws.serializeAttachment(encode(attachment))
    )

  const readAttachment = (ws: WebSocket): Effect.Effect<Option.Option<A>> =>
    Effect.suspend(() => {
      const attachment = peek(ws)
      if (Option.isSome(attachment) || !closeQuietly(ws, 1011, UNREADABLE)) return Effect.succeed(attachment)
      return Effect.as(logSocket("warn", HERA_SOCKET_ATTACHMENT_UNREADABLE), attachment)
    })

  const connections = fn("HeraDurableSocket.connections")(function* (tag?: string) {
    const found: Array<HeraSocketConnection<A>> = []
    for (const ws of ctx.getWebSockets(tag)) {
      if (!isOpen(ws)) continue
      const attachment = yield* readAttachment(ws)
      if (Option.isSome(attachment)) found.push({ ws, attachment: attachment.value })
    }
    return found
  })

  const broadcastText = fn("HeraDurableSocket.broadcast")(function* (
    text: string,
    filter?: (attachment: A, ws: WebSocket) => boolean
  ) {
    let sent = 0
    let dropped = 0
    for (const { ws, attachment } of yield* connections()) {
      if (filter !== undefined && !filter(attachment, ws)) continue
      if (sendText(ws, text)) sent += 1
      else dropped += 1
    }
    return { sent, dropped }
  })

  const eventText = (seq: number, eventJson: string): string =>
    `{${JSON.stringify(discriminator)}:"event","seq":${seq},"event":${eventJson}}`

  const sendPage = (ws: WebSocket, { floor, head, events }: ReplayPage): HeraSocketReplay => {
    if (events === null) {
      sendText(ws, JSON.stringify({ [discriminator]: "resync", floor, head }))
      return { resync: true, sent: 0, floor, head }
    }
    let sent = 0
    for (const { seq, event_json } of events) {
      if (!sendText(ws, eventText(Number(seq), event_json))) break
      sent += 1
    }
    return { resync: false, sent, floor, head }
  }

  const accept = fn("HeraDurableSocket.accept")(function* (
    ws: WebSocket,
    accepting: HeraSocketAcceptOptions<A>,
    page?: ReplayPage
  ) {
    const { replaceTag, replaceCloseCode = 1000, replaceCloseReason = "replaced" } = accepting
    assertClose(replaceCloseCode, replaceCloseReason)
    const tags = new Set([...(replaceTag === undefined ? [] : [replaceTag]), ...(accepting.tags ?? [])])
    // Everything that can refuse comes before the accept, and the accept before the sockets it replaces.
    yield* attach("accept", ws, accepting.attachment)
    const replaced = replaceTag === undefined ? [] : ctx.getWebSockets(replaceTag)
    yield* refusing("accept", "The platform refused the socket: it takes at most 10 tags of 256 characters each", () => {
      if (autoResponse !== undefined && !edgeSet) {
        ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair(autoResponse.request, autoResponse.response))
        edgeSet = true
      }
      ctx.acceptWebSocket(ws, [...tags])
    })
    const closed = replaced.filter((old) => closeQuietly(old, replaceCloseCode, replaceCloseReason))
    return { replaced: closed.length, replay: page === undefined ? undefined : sendPage(ws, page) }
  })

  const closeEach = (sockets: ReadonlyArray<WebSocket>, code: number, reason: string): number => {
    assertClose(code, reason)
    return sockets.filter((ws) => closeQuietly(ws, code, reason)).length
  }

  const ended = (ws: WebSocket): HeraSocketClosed<A> => ({
    attachment: peek(ws),
    orphanedTags: ctx.getTags(ws).filter((tag) => !ctx.getWebSockets(tag).some((other) => other !== ws && isOpen(other))),
  })

  const onMessage = fn("HeraDurableSocket.onMessage")(function* (ws: WebSocket, data: string | ArrayBuffer) {
    // A frame already on its way when the object closed the socket: a revoked client is not served.
    if (!isOpen(ws)) return
    const attachment = yield* readAttachment(ws)
    if (Option.isNone(attachment)) return
    const inbound = read(data)
    if (inbound.kind === "frame") {
      const { name, frame, handle } = inbound
      return yield* Effect.suspend(() => handle(frame, { ws, attachment: attachment.value }, base)).pipe(
        Effect.catchCause((cause) => {
          if (Cause.hasInterruptsOnly(cause)) return Effect.failCause(cause as Cause.Cause<never>)
          closeQuietly(ws, 1011, "internal error")
          return logSocket("error", HERA_SOCKET_HANDLER_FAILED, { frame: name, ...safeDefectFields(Cause.squash(cause)) })
        })
      )
    }
    if (inbound.kind === "refused") {
      const { reason, name } = inbound
      if (refusal === "close") closeQuietly(ws, 1008, "bad frame")
      else sendText(ws, JSON.stringify({ [discriminator]: "error", code: "bad_frame", reason }))
      return yield* logSocket("warn", HERA_SOCKET_FRAME_REFUSED, { reason, ...(name === undefined ? {} : { frame: name }) })
    }
    if (inbound.kind === "binary") closeQuietly(ws, 1003, "text frames only")
    else closeQuietly(ws, 1009, "frame too large")
    return yield* logSocket("warn", HERA_SOCKET_FRAME_REFUSED, { reason: inbound.kind })
  })

  const base: HeraDurableSocketInstance<A, R> = {
    accept: (ws, accepting) => inOneTurn(Effect.map(accept(ws, accepting), ({ replaced }) => ({ replaced }))),
    readAttachment,
    writeAttachment: (ws, attachment) => attach("writeAttachment", ws, attachment),
    connections: (tag) => inOneTurn(connections(tag)),
    send: (ws, frame) => Effect.sync(() => sendText(ws, JSON.stringify(frame))),
    broadcast: (frame, filter) => inOneTurn(Effect.suspend(() => broadcastText(JSON.stringify(frame), filter))),
    closeTagged: (tag, code = 1000, reason = "") => Effect.sync(() => closeEach(ctx.getWebSockets(tag), code, reason)),
    closeAll: (code = 1001, reason = "going away") =>
      Effect.sync(() => {
        closeEach(ctx.getWebSockets(), code, reason)
      }),
    onMessage,
    onClose: (ws, code) =>
      Effect.sync(() => {
        const closed = ended(ws)
        answerClose(ws, code)
        return closed
      }),
    onError: (ws, error) =>
      Effect.suspend(() => {
        const closed = ended(ws)
        closeQuietly(ws, 1011, "internal error")
        return Effect.as(logSocket("warn", HERA_SOCKET_ERRORED, { ...safeDefectFields(error) }), closed)
      }),
  }
  if (log === undefined) return base
  const replaying: HeraReplaySocketInstance<A, R> = {
    ...base,
    accept: (ws, accepting) =>
      inOneTurn(
        accepting.resumeFrom === undefined
          ? accept(ws, accepting)
          : Effect.flatMap(log.after(accepting.resumeFrom), (page) => accept(ws, accepting, page))
      ),
    publish: (event) =>
      inOneTurn(
        Effect.suspend(() => {
          const eventJson = JSON.stringify(event)
          return Effect.flatMap(log.append(eventJson), (seq) =>
            Effect.map(broadcastText(eventText(seq, eventJson)), (delivery) => ({ seq, ...delivery }))
          )
        })
      ),
    replay: (ws, cursor) => inOneTurn(Effect.map(log.after(cursor), (page) => sendPage(ws, page))),
  }
  return replaying
}
