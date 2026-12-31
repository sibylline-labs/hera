import * as Effect from "effect/Effect"
import * as Queue from "effect/Queue"
import * as Stream from "effect/Stream"
import {
  DEFAULT_HTTP_TIMEOUT_MS,
  DEFAULT_MAX_RESPONSE_BYTES,
  type HeraHttpError,
  makeRateLimitedHttpError,
  makeRedirectRefusedHttpError,
  type RateLimitedError,
} from "./errors.js"
import { parseRetryAfter } from "./retry-after.js"
import { checkedSocketUrl, safeSocketUrl, socketError } from "./websocket-errors.js"
import { type HeraWebSocketLike, type HeraWebSocketMessage, listenSocket } from "./websocket-inbox.js"

export type { HeraWebSocketLike, HeraWebSocketMessage } from "./websocket-inbox.js"

/** Default whole-session deadline, connect included. */
export const DEFAULT_WEBSOCKET_SESSION_TIMEOUT_MS = 60_000

/** What an upgrade `fetch` answers; workerd's `Response` carries `webSocket`. */
export interface HeraWebSocketReply {
  readonly status: number
  readonly headers: { get(name: string): string | null }
  readonly body?: { cancel(): Promise<unknown> } | null
  readonly webSocket?: HeraWebSocketLike | null
}

/** The transport the upgrade goes through: the global `fetch`, or a service binding's. */
export type HeraWebSocketFetch = (
  url: string,
  init: { readonly headers: Headers; readonly redirect: "manual"; readonly signal: AbortSignal }
) => Promise<HeraWebSocketReply>

export interface HeraWebSocketOptions {
  /** `wss:` / `https:`, or `ws:` / `http:` on loopback. Userinfo is refused. */
  readonly url: string | URL
  /** Requested subprotocols, in order. */
  readonly protocols?: ReadonlyArray<string> | undefined
  /** The subprotocols the server may select, when not every requested one. */
  readonly acceptProtocols?: ReadonlyArray<string> | undefined
  readonly headers?: Readonly<Record<string, string>> | undefined
  /** A further check on the URL, such as a host pin. `false` sends nothing. */
  readonly allowUrl?: ((url: URL) => boolean) | undefined
  /** How long the upgrade may take to answer. Default `10_000`. */
  readonly handshakeTimeoutMs?: number | undefined
  /** The whole session, connect and `use` together. Default `60_000`. */
  readonly timeoutMs?: number | undefined
  /** Total inbound bytes over the session. Default 64 KiB. */
  readonly maxBytes?: number | undefined
  readonly fetch?: HeraWebSocketFetch | undefined
}

export interface HeraWebSocketSession {
  /** The subprotocol the server selected, `null` when none was requested. */
  readonly protocol: string | null
  readonly send: (data: string | ArrayBuffer | Uint8Array) => Effect.Effect<void, HeraHttpError>
  /** The next frame. Fails once the socket has closed and the frames before the close are read. */
  readonly receive: Effect.Effect<HeraWebSocketMessage, HeraHttpError>
  /** Every frame as `receive` reads it. It never ends on its own: take until your done frame. */
  readonly messages: Stream.Stream<HeraWebSocketMessage, HeraHttpError>
}

interface Held {
  socket?: HeraWebSocketLike | null | undefined
  accepted?: boolean
}

/** Never throws: the runtime may already have closed the socket. */
function dispose(held: Held): void {
  const socket = held.socket
  held.socket = undefined
  if (socket === null || socket === undefined) return
  try {
    if (held.accepted !== true) socket.accept()
    socket.close(1000)
  } catch {
    // already closed
  }
}

const runtimeFetch: HeraWebSocketFetch = (url, init) =>
  (globalThis.fetch as unknown as HeraWebSocketFetch)(url, init)

function upgrade(options: HeraWebSocketOptions, url: URL, safeUrl: string, held: Held) {
  return Effect.tryPromise({
    // The signal is aborted only while the reply is pending: on workerd, aborting it after the 101
    // ends the socket.
    try: async (signal) => {
      const headers = new Headers(options.headers)
      headers.set("upgrade", "websocket")
      if (options.protocols?.length) {
        headers.set("sec-websocket-protocol", options.protocols.join(", "))
      }
      const send = options.fetch ?? runtimeFetch
      const reply = await send(url.href, { headers, redirect: "manual", signal })
      // Held here, inside the promise, so no interrupt separates the reply from the release.
      if (signal.aborted) dispose({ socket: reply.webSocket })
      else held.socket = reply.webSocket
      return reply
    },
    catch: (cause) =>
      socketError("NetworkError", "ws-connect-failed", safeUrl, {
        cause: cause instanceof Error ? cause.name : undefined,
      }),
  })
}

function refusal(reply: HeraWebSocketReply, url: string): HeraHttpError | RateLimitedError {
  void reply.body?.cancel().catch(() => {})
  const status = reply.status
  if (status === 429) {
    return makeRateLimitedHttpError(url, "GET", parseRetryAfter(reply.headers.get("retry-after")), "")
  }
  if (status >= 300 && status < 400) return makeRedirectRefusedHttpError(url, "GET", status)
  return socketError("HttpStatusError", "ws-upgrade-refused", url, { status })
}

function open(
  options: HeraWebSocketOptions,
  reply: HeraWebSocketReply,
  url: string,
  held: Held
): Effect.Effect<HeraWebSocketSession, HeraHttpError | RateLimitedError> {
  const socket = held.socket
  if (reply.status !== 101 || socket === null || socket === undefined) {
    return Effect.fail(refusal(reply, url))
  }
  const protocol = reply.headers.get("sec-websocket-protocol")
  const requested = options.protocols ?? []
  const selectable = options.acceptProtocols ?? requested
  const expected =
    requested.length === 0 ? protocol === null : protocol !== null && selectable.includes(protocol)
  if (!expected) {
    return Effect.fail(socketError("NetworkError", "ws-protocol-mismatch", url, { status: 101 }))
  }
  return Effect.gen(function* () {
    const queue = yield* Queue.make<HeraWebSocketMessage, HeraHttpError>()
    const inbox = yield* Effect.try({
      try: () => {
        const listening = listenSocket(socket, queue, url, options.maxBytes ?? DEFAULT_MAX_RESPONSE_BYTES)
        socket.accept()
        held.accepted = true
        return listening
      },
      catch: () => socketError("NetworkError", "ws-socket-failed", url),
    })
    return {
      protocol,
      send: (data) =>
        Effect.suspend(() => {
          if (inbox.isEnded()) return Effect.fail(socketError("NetworkError", "ws-closed-early", url))
          return Effect.try({
            try: () => socket.send(data),
            catch: () => socketError("NetworkError", "ws-send-failed", url),
          })
        }),
      receive: Queue.take(queue),
      messages: Stream.fromQueue(queue),
    } satisfies HeraWebSocketSession
  })
}

/**
 * Opens a WebSocket with a `fetch` upgrade, runs `use` over it and closes it on every way out.
 *
 * `use` returning is what "done" means: a close it observes before that fails with
 * `ws-closed-early`. One attempt, no redirect followed. Errors carry the URL's origin and path
 * only, never a header, a subprotocol or what the transport threw.
 */
function session<A, E, R>(
  options: HeraWebSocketOptions,
  use: (socket: HeraWebSocketSession) => Effect.Effect<A, E, R>
): Effect.Effect<A, E | HeraHttpError | RateLimitedError, R> {
  return Effect.suspend(() => {
    const safeUrl = safeSocketUrl(options.url)
    const url = checkedSocketUrl(options.url, options.allowUrl)
    if (url === undefined) {
      return Effect.fail(socketError("NetworkError", "ws-url-refused", safeUrl))
    }
    const held: Held = {}
    const handshakeTimeoutMs = options.handshakeTimeoutMs ?? DEFAULT_HTTP_TIMEOUT_MS
    const timeoutMs = options.timeoutMs ?? DEFAULT_WEBSOCKET_SESSION_TIMEOUT_MS
    const deadline = (slug: string, ms: number) => ({
      duration: ms,
      orElse: () => Effect.fail(socketError("Timeout", slug, safeUrl, { timeoutMs: ms })),
    })
    return upgrade(options, url, safeUrl, held).pipe(
      Effect.timeoutOrElse(deadline("ws-handshake-timeout", handshakeTimeoutMs)),
      Effect.flatMap((reply) => open(options, reply, safeUrl, held)),
      Effect.flatMap(use),
      Effect.timeoutOrElse(deadline("ws-session-timeout", timeoutMs)),
      Effect.ensuring(Effect.sync(() => dispose(held)))
    )
  })
}

/** Outbound WebSocket sessions from a Worker. */
export const HeraWebSocket = { session } as const
