import * as Cause from "effect/Cause"
import * as Queue from "effect/Queue"
import type { HeraHttpError } from "./errors.js"
import { socketError } from "./websocket-errors.js"

/** A text frame as `string`, a binary frame as bytes whatever the runtime delivered it as. */
export type HeraWebSocketMessage = string | Uint8Array

/** The socket surface used: what a `fetch` upgrade answers on workerd, or a test double. */
export interface HeraWebSocketLike {
  accept(): void
  send(data: string | ArrayBuffer | Uint8Array): void
  close(code?: number, reason?: string): void
  addEventListener(type: "message", listener: (event: { readonly data: unknown }) => void): void
  addEventListener(type: "close", listener: (event: { readonly code?: number }) => void): void
  addEventListener(type: "error", listener: (event: unknown) => void): void
}

export interface SocketInbox {
  readonly queue: Queue.Queue<HeraWebSocketMessage, HeraHttpError>
  /** No further frame can be sent or will be read off the socket. */
  readonly isEnded: () => boolean
}

interface Frame {
  readonly byteLength: number
  readonly read: () => HeraWebSocketMessage | Promise<HeraWebSocketMessage>
}

function frameOf(data: unknown): Frame | undefined {
  if (typeof data === "string") {
    return { byteLength: new TextEncoder().encode(data).byteLength, read: () => data }
  }
  if (data instanceof ArrayBuffer) {
    return { byteLength: data.byteLength, read: () => new Uint8Array(data) }
  }
  if (data instanceof Uint8Array) return { byteLength: data.byteLength, read: () => data }
  if (data instanceof Blob) {
    return { byteLength: data.size, read: async () => new Uint8Array(await data.arrayBuffer()) }
  }
  return undefined
}

/**
 * Queues a socket's frames in arrival order. One promise chain carries frames and the end alike,
 * so a `Blob` still being read is delivered before the close that followed it. `maxBytes` bounds
 * everything received over the socket's life; an empty frame costs one byte.
 */
export function listenSocket(
  socket: HeraWebSocketLike,
  queue: Queue.Queue<HeraWebSocketMessage, HeraHttpError>,
  url: string,
  maxBytes: number
): SocketInbox {
  let ended = false
  let received = 0
  let chain: Promise<unknown> = Promise.resolve()
  const after = (step: () => unknown) => {
    chain = chain.then(step)
  }
  const fail = (error: HeraHttpError) => Queue.failCauseUnsafe(queue, Cause.fail(error))
  const end = (error: HeraHttpError) => {
    if (ended) return
    ended = true
    after(() => fail(error))
  }
  const unreadable = () => socketError("DecodeError", "ws-frame-unreadable", url)

  socket.addEventListener("message", (event) => {
    if (ended) return
    const frame = frameOf(event.data)
    if (frame === undefined) return end(unreadable())
    received += Math.max(1, frame.byteLength)
    if (received > maxBytes) {
      return end(socketError("PayloadTooLarge", "ws-payload-too-large", url, { maxBytes }))
    }
    after(async () => {
      try {
        Queue.offerUnsafe(queue, await frame.read())
      } catch {
        ended = true
        fail(unreadable())
      }
    })
  })
  socket.addEventListener("close", (event) =>
    end(socketError("NetworkError", "ws-closed-early", url, { cause: { closeCode: event.code } }))
  )
  socket.addEventListener("error", () => end(socketError("NetworkError", "ws-socket-failed", url)))

  return { queue, isEnded: () => ended }
}
