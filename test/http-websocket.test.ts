import * as Effect from "effect/Effect"
import * as Stream from "effect/Stream"
import { describe, expect, it } from "vitest"
import {
  HeraHttpError,
  HeraWebSocket,
  type HeraWebSocketFetch,
  type HeraWebSocketOptions,
  type HeraWebSocketReply,
  type HeraWebSocketSession,
  RateLimitedError,
} from "../src/core/http/index.js"

type Listener = (event: never) => void

class FakeSocket {
  readonly sent: unknown[] = []
  readonly closes: Array<number | undefined> = []
  accepted = false
  private readonly listeners: Record<string, Listener[]> = {}
  /** Runs once the client accepts, which is when a real socket starts delivering. */
  constructor(private readonly script: (socket: FakeSocket) => void = () => {}) {}
  accept() {
    this.accepted = true
    queueMicrotask(() => this.script(this))
  }
  send(data: unknown) {
    this.sent.push(data)
  }
  close(code?: number) {
    this.closes.push(code)
  }
  addEventListener(type: string, listener: Listener) {
    ;(this.listeners[type] ??= []).push(listener)
  }
  emit(type: string, event: object) {
    for (const listener of this.listeners[type] ?? []) listener(event as never)
  }
}

const reply = (socket: FakeSocket | null, protocol: string | null = null, status = 101): HeraWebSocketReply => ({
  status,
  headers: { get: (name) => (name === "sec-websocket-protocol" ? protocol : null) },
  webSocket: socket,
})

const answering = (value: HeraWebSocketReply): HeraWebSocketFetch => () => Promise.resolve(value)

const URL_IN = "wss://api.example.test/process?token=hunter2"

const run = <A, E>(
  options: Partial<HeraWebSocketOptions>,
  use: (socket: HeraWebSocketSession) => Effect.Effect<A, E>
) => Effect.runPromise(HeraWebSocket.session({ url: URL_IN, ...options }, use))

const failure = (options: Partial<HeraWebSocketOptions>, use = (s: HeraWebSocketSession) => s.receive) =>
  run(options, (socket) => use(socket)).then(
    () => {
      throw new Error("expected a failure")
    },
    (error: unknown) => error as HeraHttpError
  )

describe("HeraWebSocket.session", () => {
  // admits: boundary-io: a Blob is read asynchronously and could be overtaken by a later frame
  it("delivers Blob, ArrayBuffer and text frames in arrival order, then closes with 1000", async () => {
    const socket = new FakeSocket((peer) => {
      peer.emit("message", { data: new Blob([new Uint8Array([1])]) })
      peer.emit("message", { data: new Uint8Array([2]).buffer })
      peer.emit("message", { data: "three" })
    })
    let requested: { url: string; headers: Headers } | undefined
    const frames = await run(
      {
        protocols: ["v2", "token.hunter2"],
        acceptProtocols: ["v2"],
        fetch: (url, init) => {
          requested = { url, headers: init.headers }
          return Promise.resolve(reply(socket, "v2"))
        },
      },
      (session) =>
        session.send("hello").pipe(Effect.andThen(session.messages.pipe(Stream.take(3), Stream.runCollect)))
    )
    expect(Array.from(frames)).toEqual([new Uint8Array([1]), new Uint8Array([2]), "three"])
    expect(requested?.url).toBe("https://api.example.test/process?token=hunter2")
    expect(requested?.headers.get("upgrade")).toBe("websocket")
    expect(requested?.headers.get("sec-websocket-protocol")).toBe("v2, token.hunter2")
    expect(socket.sent).toEqual(["hello"])
    expect(socket.closes).toEqual([1000])
  })

  // admits: boundary-io: the selected protocol is parsed off the upgrade reply
  it.each([
    ["another protocol", ["v2"], "v1"],
    ["a requested but unacceptable protocol", ["v2", "token.x"], "token.x"],
    ["no protocol", ["v2"], null],
    ["an unrequested protocol", [], "v2"],
  ])("refuses %s and closes the socket", async (_name, protocols, selected) => {
    const socket = new FakeSocket()
    const error = await failure({ protocols, acceptProtocols: protocols.slice(0, 1), fetch: answering(reply(socket, selected)) })
    expect(error.slug).toBe("ws-protocol-mismatch")
    expect(socket.closes).toEqual([1000])
    expect(socket.sent).toEqual([])
  })

  // admits: algorithmic: the status branches of a refused upgrade
  it("refuses a non-101 reply with its status, without a query or header in the error", async () => {
    const error = await failure({ fetch: answering(reply(null, null, 403)) })
    expect(error).toBeInstanceOf(HeraHttpError)
    expect([error.reason, error.slug, error.status]).toEqual(["HttpStatusError", "ws-upgrade-refused", 403])
    expect(JSON.stringify(error) + error.message).not.toContain("hunter2")
    expect((await failure({ fetch: answering(reply(null, null, 302)) })).reason).toBe("RedirectRefused")
    expect(await failure({ fetch: answering(reply(null, null, 429)) })).toBeInstanceOf(RateLimitedError)
  })

  // admits: integration: the close must queue behind frames still being read
  it("fails a 1006 close before done, after the frames that preceded it", async () => {
    const socket = new FakeSocket((peer) => {
      peer.emit("message", { data: new Blob([new Uint8Array([7])]) })
      peer.emit("close", { code: 1006 })
    })
    const seen: unknown[] = []
    const error = await failure({ fetch: answering(reply(socket)) }, (session) =>
      session.receive.pipe(
        Effect.tap((frame) => Effect.sync(() => seen.push(frame))),
        Effect.andThen(session.receive)
      )
    )
    expect(seen).toEqual([new Uint8Array([7])])
    expect(error.slug).toBe("ws-closed-early")
    expect(error.cause).toEqual({ closeCode: 1006 })
    await expect(
      run({ fetch: answering(reply(new FakeSocket((peer) => peer.emit("close", { code: 1006 })))) }, (session) =>
        session.receive.pipe(Effect.ignore, Effect.andThen(session.send("late")))
      )
    ).rejects.toMatchObject({ slug: "ws-closed-early" })
  })

  // admits: integration: a timer interrupts the upgrade and the reply arrives afterwards
  it("times out a slow handshake, aborts it and closes a socket that arrives late", async () => {
    const socket = new FakeSocket()
    let signal: AbortSignal | undefined
    let arrive: (value: HeraWebSocketReply) => void = () => {}
    const late = new Promise<HeraWebSocketReply>((resolve) => (arrive = resolve))
    const error = await failure({
      handshakeTimeoutMs: 5,
      fetch: (_url, init) => {
        signal = init.signal
        return late
      },
    })
    expect([error.reason, error.slug, error.timeoutMs]).toEqual(["Timeout", "ws-handshake-timeout", 5])
    expect(signal?.aborted).toBe(true)
    arrive(reply(socket))
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(socket.closes).toEqual([1000])
  })

  // admits: integration: the session deadline interrupts the caller's own read
  it("times out the whole session and closes the socket, leaving the fetch signal alone", async () => {
    const socket = new FakeSocket()
    let signal: AbortSignal | undefined
    const error = await failure({
      timeoutMs: 10,
      fetch: (_url, init) => {
        signal = init.signal
        return Promise.resolve(reply(socket))
      },
    })
    expect(error.slug).toBe("ws-session-timeout")
    expect(socket.closes).toEqual([1000])
    expect(signal?.aborted).toBe(false)
  })

  // admits: algorithmic: the running total over the session
  it("fails once inbound frames pass maxBytes", async () => {
    const socket = new FakeSocket((peer) => {
      peer.emit("message", { data: "abc" })
      peer.emit("message", { data: new Uint8Array(3).buffer })
    })
    const error = await failure({ maxBytes: 5, fetch: answering(reply(socket)) }, (session) =>
      session.receive.pipe(Effect.andThen(session.receive))
    )
    expect([error.reason, error.slug, error.maxBytes]).toEqual(["PayloadTooLarge", "ws-payload-too-large", 5])
  })

  // admits: algorithmic: each way a URL is refused before anything is sent
  it.each([
    ["ws://api.example.test/x", undefined],
    ["wss://user:hunter2@api.example.test/x", undefined],
    ["ftp://api.example.test/x", undefined],
    ["not a url", undefined],
    ["wss://api.example.test/x", (url: URL) => url.hostname.endsWith(".allowed.test")],
  ])("sends nothing to %s", async (url, allowUrl) => {
    let calls = 0
    const error = await failure({
      url,
      allowUrl,
      fetch: () => {
        calls++
        return Promise.resolve(reply(new FakeSocket()))
      },
    })
    expect(error.slug).toBe("ws-url-refused")
    expect(error.url).not.toContain("hunter2")
    expect(calls).toBe(0)
  })

  // admits: boundary-io: a transport's message can quote the request's headers
  it("keeps only the name of what the transport threw", async () => {
    const error = await failure({ fetch: () => Promise.reject(new TypeError("bad header hunter2")) })
    expect([error.slug, error.cause]).toEqual(["ws-connect-failed", "TypeError"])
  })
})
