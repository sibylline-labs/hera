import type * as Effect from "effect/Effect"
import type * as Option from "effect/Option"
import * as Schema from "effect/Schema"
import { HeraError } from "../../../core/errors/index.js"
import type { HeraKeyedSqlClient, HeraSqlError } from "../types.js"

/** An accept or an attachment write the platform or the schema refused. Nothing was accepted or stored. */
export const HeraDurableSocketError = HeraError.define("HeraDurableSocketError", {
  code: "internal_error",
  publicMessage: "The WebSocket could not be accepted",
  fields: { operation: Schema.String, reason: Schema.String },
})
export type HeraDurableSocketError = InstanceType<typeof HeraDurableSocketError>

/** An open socket and its decoded attachment. */
export interface HeraSocketConnection<A> {
  readonly ws: WebSocket
  readonly attachment: A
}

/** One kind of inbound frame: the shape of the whole frame, and what to do with it. */
export interface HeraSocketFrame<Frame, A, R> {
  /** Decodes the parsed frame, discriminator included. A key it does not declare refuses the frame. */
  readonly schema: Schema.Codec<Frame, unknown>
  /** A failure or a defect closes the socket `1011`. Frames interleave while it waits on I/O. */
  readonly handle: (
    frame: Frame,
    connection: HeraSocketConnection<A>,
    live: HeraSocketPeers<A>
  ) => Effect.Effect<unknown, unknown, R>
}

/** What a handler answers with. Naming the helper's own property there would make its type circular. */
export type HeraSocketPeers<A> = Pick<
  HeraDurableSocketInstance<A, never>,
  "send" | "broadcast" | "connections" | "writeAttachment" | "closeTagged"
>

/** The frames a client may send, by the value of their discriminator. */
export type HeraSocketInbound<Frames, A, R> = { readonly [Name in keyof Frames]: HeraSocketFrame<Frames[Name], A, R> }

export interface HeraSocketReplayOptions {
  readonly db: Pick<HeraKeyedSqlClient, "query" | "transactSync">
  /** How many of the newest events are kept. */
  readonly maxEvents: number
}

export interface HeraDurableSocketOptions<A, Frames, R> {
  readonly ctx: DurableObjectState
  /** What a socket carries through hibernation, decoded on every read. */
  readonly attachment: Schema.Codec<A, unknown>
  /** Omit it for a socket that only listens: every inbound frame is then refused. */
  readonly inbound?: HeraSocketInbound<Frames, A, R> | undefined
  /** The key that names a frame's kind, inbound and in the frames the helper sends (default `type`). */
  readonly discriminator?: string | undefined
  /** The largest inbound frame, in UTF-8 bytes (default 65,536). A larger one closes the socket `1009`. */
  readonly maxFrameBytes?: number | undefined
  /** What an unlisted or malformed frame gets: an `error` frame (`reply`, the default) or a `1008` close. */
  readonly refusal?: "reply" | "close" | undefined
  /** Answered by the platform without waking the object. The text must match exactly. */
  readonly autoResponse?: { readonly request: string; readonly response: string } | undefined
}

export interface HeraSocketAcceptOptions<A> {
  readonly attachment: A
  readonly tags?: ReadonlyArray<string> | undefined
  /** Also a tag of this socket. Every open socket that carries it is closed once this one is accepted. */
  readonly replaceTag?: string | undefined
  /** Default `1000`. */
  readonly replaceCloseCode?: number | undefined
  /** Default `replaced`. */
  readonly replaceCloseReason?: string | undefined
}

/** How many open sockets a frame reached, and how many turned out dead and were closed. */
export interface HeraSocketDelivery {
  readonly sent: number
  readonly dropped: number
}

/** What `replay` did. With `resync` the client was told to reload, and `sent` is 0. */
export interface HeraSocketReplay {
  readonly resync: boolean
  readonly sent: number
  /** The oldest event kept, and the newest; both 0 before the first. */
  readonly floor: number
  readonly head: number
}

export interface HeraSocketClosed<A> {
  /** `None` when the attachment did not decode. */
  readonly attachment: Option.Option<A>
  /**
   * The socket's tags that no other open socket carries. Release per-tag state for these only: a
   * replaced socket closes after its replacement was accepted, and shares its tag.
   */
  readonly orphanedTags: ReadonlyArray<string>
}

export interface HeraDurableSocketInstance<A, R, Accept = HeraSocketAcceptOptions<A>, Accepted = { readonly replaced: number }, AcceptError = never> {
  /**
   * Accepts `ws` (the server end of a `WebSocketPair`) for hibernation. It makes no decision about who
   * is connecting: authenticate and authorize first, with no `await` between that check and this call.
   */
  readonly accept: (ws: WebSocket, options: Accept) => Effect.Effect<Accepted, HeraDurableSocketError | AcceptError>
  /** The socket's attachment. One that does not decode closes the socket `1011` and answers `None`. */
  readonly readAttachment: (ws: WebSocket) => Effect.Effect<Option.Option<A>>
  readonly writeAttachment: (ws: WebSocket, attachment: A) => Effect.Effect<void, HeraDurableSocketError>
  /** The open sockets, or those that carry `tag`. */
  readonly connections: (tag?: string) => Effect.Effect<ReadonlyArray<HeraSocketConnection<A>>>
  /** Sends `frame` as JSON; false when the socket was not open. */
  readonly send: (ws: WebSocket, frame: object) => Effect.Effect<boolean>
  /** Sends `frame` as JSON to every open socket, or those `filter` accepts. */
  readonly broadcast: (
    frame: object,
    filter?: (attachment: A, ws: WebSocket) => boolean
  ) => Effect.Effect<HeraSocketDelivery>
  /** Closes every socket that carries `tag`, whatever its attachment holds; answers how many were open. */
  readonly closeTagged: (tag: string, code?: number, reason?: string) => Effect.Effect<number>
  /** Closes every socket (default `1001`). Return it from `beforePurge()`. */
  readonly closeAll: (code?: number, reason?: string) => Effect.Effect<void>
  /** The body of `webSocketMessage`. */
  readonly onMessage: (ws: WebSocket, data: string | ArrayBuffer) => Effect.Effect<void, never, R>
  /** The body of `webSocketClose`: completes the close and answers what to release. */
  readonly onClose: (ws: WebSocket, code: number) => Effect.Effect<HeraSocketClosed<A>>
  /** The body of `webSocketError`. The platform does not call `webSocketClose` as well. */
  readonly onError: (ws: WebSocket, error: unknown) => Effect.Effect<HeraSocketClosed<A>>
}

export interface HeraReplaySocketAcceptOptions<A> extends HeraSocketAcceptOptions<A> {
  /** The last `seq` the client saw. The events after it are sent before any new one. */
  readonly resumeFrom?: number | undefined
}

export interface HeraReplaySocketAccepted {
  readonly replaced: number
  /** `undefined` without `resumeFrom`. */
  readonly replay: HeraSocketReplay | undefined
}

/** A socket helper made with `replay`. */
export interface HeraReplaySocketInstance<A, R>
  extends HeraDurableSocketInstance<A, R, HeraReplaySocketAcceptOptions<A>, HeraReplaySocketAccepted, HeraSqlError> {
  /**
   * Stores `event`, then sends `{ type: "event", seq, event }` to every open socket. Any socket may
   * replay it later, so it must be fit for all of them; `broadcast` narrows, and is not replayed.
   */
  readonly publish: (event: object) => Effect.Effect<HeraSocketDelivery & { readonly seq: number }, HeraSqlError>
  /**
   * Sends the events after `cursor` in order, or `{ type: "resync", floor, head }` when some are no
   * longer kept. A socket already receiving can see an event twice: drop a `seq` it has seen.
   */
  readonly replay: (ws: WebSocket, cursor: number) => Effect.Effect<HeraSocketReplay, HeraSqlError>
}
