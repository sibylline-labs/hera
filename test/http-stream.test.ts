import { spawnSync } from "node:child_process"
import { mkdtempSync, rmSync } from "node:fs"
import { createServer, type IncomingMessage, type ServerResponse } from "node:http"
import type { AddressInfo } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import * as Effect from "effect/Effect"
import * as Fiber from "effect/Fiber"
import { afterEach, describe, expect, it } from "vitest"
import { HeraHttp, type HeraHttpStreamOptions } from "../src/index"

type Handler = (req: IncomingMessage, res: ServerResponse) => void

const closers: Array<() => void> = []
afterEach(() => {
  for (const close of closers.splice(0)) close()
})

/** A real server; `closed` resolves when a request's connection goes away. */
async function serve(handler: Handler): Promise<{ readonly url: string; readonly closed: Promise<void> }> {
  let onClosed = (): void => {}
  const closed = new Promise<void>((resolve) => (onClosed = resolve))
  const server = createServer((req, res) => {
    res.on("close", onClosed)
    handler(req, res)
  })
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  closers.push(() => {
    server.closeAllConnections()
    server.close()
  })
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/`, closed }
}

const open = (options: HeraHttpStreamOptions) => Effect.runPromise(HeraHttp.stream(options))
const refusal = (options: HeraHttpStreamOptions) => Effect.runPromise(Effect.flip(HeraHttp.stream(options)))
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

const decoder = new TextDecoder()
const nextText = async (reader: ReadableStreamDefaultReader<Uint8Array>) => decoder.decode((await reader.read()).value)
const failureOf = (read: Promise<unknown>): Promise<unknown> => read.then(() => "no failure", (error: unknown) => error)

/** Sends one event and then nothing. */
const oneThenSilence: Handler = (_req, res) => {
  res.writeHead(200, { "content-type": "text/event-stream" })
  res.write("data: one\n\n")
}

describe("HeraHttp.stream", () => {
  // admits: boundary-io: the server ends the body only after the client has read the first chunk, so a buffering exchange never answers; the late second chunk also outlives headerTimeoutMs
  it("answers before the body ends and passes chunks on past the header deadline", async () => {
    let finish = (): void => {}
    const { url } = await serve((_req, res) => {
      res.writeHead(201, { "content-type": "text/event-stream", "x-upstream": "yes" })
      res.write("data: one\n\n")
      finish = () => res.end("data: two\n\n")
    })
    const response = await open({ url, headerTimeoutMs: 150 })
    expect([response.status, response.headers.get("content-type"), response.headers.get("x-upstream")]).toEqual([
      201,
      "text/event-stream",
      "yes",
    ])
    const reader = response.body!.getReader()
    expect(await nextText(reader)).toBe("data: one\n\n")
    await sleep(250)
    finish()
    expect(await nextText(reader)).toBe("data: two\n\n")
    expect((await reader.read()).done).toBe(true)
  })

  // admits: boundary-io: late headers and a refused reply whose error body never ends are both a socket that stays open
  it("fails Timeout at headerTimeoutMs for late headers and for an error body that never ends", async () => {
    const late = await serve(() => {})
    const stuck = await serve((_req, res) => {
      res.writeHead(500)
      res.write("partial")
    })
    for (const { url, closed } of [late, stuck]) {
      expect(await refusal({ url, headerTimeoutMs: 60 })).toMatchObject({ reason: "Timeout", slug: "http-timeout", timeoutMs: 60 })
      await closed
    }
  })

  // admits: boundary-io: a silent upstream holds the socket open; the reader must get a typed error and the server must see the connection close
  it("fails a silent body with http-idle-timeout and closes the connection", async () => {
    const { url, closed } = await serve(oneThenSilence)
    const reader = (await open({ url, idleTimeoutMs: 60 })).body!.getReader()
    await reader.read()
    const error = await failureOf(reader.read())
    expect(error).toMatchObject({ _tag: "HeraHttpError", reason: "Timeout", slug: "http-idle-timeout", status: 200, timeoutMs: 60 })
    expect((error as Error).message).toBe(`HTTP response body sent nothing for 60ms (GET ${url})`)
    await closed
  })

  // admits: algorithmic: the idle timer runs only while a read waits; one that ran from chunk to chunk would fail the slow reader
  it("does not count a slow reader as a silent upstream", async () => {
    const { url } = await serve((_req, res) => {
      res.write("one")
      setTimeout(() => res.end("two"), 20)
    })
    const reader = (await open({ url, idleTimeoutMs: 80 })).body!.getReader()
    expect(await nextText(reader)).toBe("one")
    await sleep(200)
    expect(await nextText(reader)).toBe("two")
  })

  // admits: boundary-io: abort before, during and after the headers, with and without a read waiting; each must release the socket
  it("ends with the caller's reason on abort, at any point", async () => {
    const reason = new Error("caller gone")
    let requests = 0
    const silent = await serve(() => void (requests += 1))
    expect(await refusal({ url: silent.url, signal: AbortSignal.abort(reason) })).toMatchObject({ reason: "NetworkError", cause: reason })
    expect(requests).toBe(0)
    const early = new AbortController()
    setTimeout(() => early.abort(reason), 50)
    expect(await refusal({ url: silent.url, signal: early.signal })).toMatchObject({ reason: "NetworkError", cause: reason })
    await silent.closed

    for (const waiting of [true, false]) {
      const { url, closed } = await serve(oneThenSilence)
      const abort = new AbortController()
      const reader = (await open({ url, signal: abort.signal })).body!.getReader()
      await reader.read()
      const pending = waiting ? failureOf(reader.read()) : undefined
      abort.abort(reason)
      expect(await (pending ?? failureOf(reader.read()))).toBe(reason)
      await closed
    }
  })

  // admits: boundary-io: cancelling the body and interrupting the Effect are the other two ways out, and both must close the socket
  it("closes the connection when the body is cancelled or the Effect is interrupted", async () => {
    const live = await serve(oneThenSilence)
    await (await open({ url: live.url })).body!.cancel()
    await live.closed

    let arrived = (): void => {}
    const seen = new Promise<void>((resolve) => (arrived = resolve))
    const pending = await serve(() => arrived())
    const fiber = Effect.runFork(HeraHttp.stream({ url: pending.url }))
    await seen
    await Effect.runPromise(Fiber.interrupt(fiber))
    await pending.closed
  })

  // admits: boundary-io: a connection reset part-way must not read as a clean end
  it("fails a body the transport cuts with NetworkError", async () => {
    const { url } = await serve((_req, res) => {
      res.write("one")
      setTimeout(() => res.destroy(), 30)
    })
    const reader = (await open({ url })).body!.getReader()
    expect(await nextText(reader)).toBe("one")
    expect(await failureOf(reader.read())).toMatchObject({ _tag: "HeraHttpError", reason: "NetworkError", status: 200 })
  })

  // admits: boundary-io: real replies: which statuses are refused with a bounded body, and which a relay passes on, 3xx unfollowed
  it("refuses a non-2xx or a refused redirect, and relays every status", async () => {
    let followed = 0
    const { url } = await serve((req, res) => {
      const status = Number(req.url!.slice(1))
      if (Number.isNaN(status) || status === 0) return void ((followed += 1), res.end("landed"))
      res.writeHead(status, { location: "/landed", "retry-after": "7" })
      res.end(status === 204 ? undefined : `body ${status}`)
    })
    expect(await refusal({ url: `${url}503` })).toMatchObject({ reason: "HttpStatusError", status: 503, body: "body 503" })
    expect(await refusal({ url: `${url}429` })).toMatchObject({ _tag: "RateLimitedError", retryAfterSeconds: 7, body: "body 429" })
    for (const redirect of ["refuse", "error", "manual"] as const) {
      expect(await refusal({ url: `${url}302`, redirect })).toMatchObject({ reason: "RedirectRefused", status: 302 })
    }
    expect(followed).toBe(0)
    for (const status of [302, 429, 503]) {
      const response = await open({ url: `${url}${status}`, relay: true })
      expect([response.status, response.headers.get("location"), await response.text()]).toEqual([status, "/landed", `body ${status}`])
    }
    expect(followed).toBe(0)
    expect((await open({ url: `${url}204` })).body).toBeNull()
    expect(await (await open({ url: `${url}302` })).text()).toBe("landed")
  })

  // admits: boundary-io: setTimeout fires at once for Infinity or a delay over 2^31-1, so an unchecked deadline would cut every stream
  it("dies on a deadline setTimeout cannot hold", async () => {
    for (const bad of [0, 1.5, Number.POSITIVE_INFINITY, 2 ** 31]) {
      await expect(open({ url: "http://127.0.0.1:1/", idleTimeoutMs: bad })).rejects.toThrow(RangeError)
      await expect(open({ url: "http://127.0.0.1:1/", headerTimeoutMs: bad })).rejects.toThrow(RangeError)
    }
  })

  // admits: boundary-io: Node drops `unix` and would reach the TCP server instead; only a live one shows that nothing was sent
  it("refuses unix off Bun without sending the request over TCP", async () => {
    let requests = 0
    const { url } = await serve((_req, res) => void ((requests += 1), res.end()))
    expect(await refusal({ url, unix: "/run/daemon.sock" })).toMatchObject({ reason: "NetworkError" })
    expect(requests).toBe(0)
  })

  // admits: boundary-io: Bun's own fetch: the unix socket, delivery, the idle deadline, an undecoded relay and a streamed upload
  it("streams over a unix socket on Bun", () => {
    const dir = mkdtempSync(join(tmpdir(), "hera-unix-"))
    try {
      const run = spawnSync("bun", [join(import.meta.dirname, "fixtures", "stream-bun-unix.ts"), join(dir, "s.sock")], {
        encoding: "utf8",
        timeout: 20_000,
      })
      expect(run.status, run.stderr).toBe(0)
      expect(JSON.parse(run.stdout)).toEqual({
        events: ["one", "two"],
        idle: "http-idle-timeout",
        relayed: [418, true],
        echoed: "streamed up",
      })
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }, 30_000)
})
