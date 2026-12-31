import { spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import { mkdirSync } from "node:fs"
import { createServer, type IncomingHttpHeaders, type Server } from "node:http"
import type { AddressInfo } from "node:net"
import { join } from "node:path"
import { gzipSync } from "node:zlib"
import { Miniflare } from "miniflare"
import { afterAll, beforeAll, describe, expect, test } from "vitest"

/**
 * `HeraHttp.forward` through `Hera.publicRoute` on workerd, with a real Node HTTP server as the
 * upstream. Node cannot build a `101` `Response`, so the upgrade is only testable here.
 */
const repoRoot = join(import.meta.dirname, "..", "..")
const outDir = join(repoRoot, "data", "scratch", "workerd-forward")

const HOSTILE = {
  "Set-Cookie": "session=evil",
  "Access-Control-Allow-Origin": "https://evil.test",
  "WWW-Authenticate": "Basic",
  "X-Upstream": "leak",
}

let mf: Miniflare | undefined
let server: Server | undefined
let base: URL
let upgradeHeaders: IncomingHttpHeaders = {}
/** Resolves when the `/sse` response's connection closes. */
let sseClosed: Promise<void> = Promise.resolve()

/** Accepts the handshake with hostile headers, then echoes each short masked text frame. */
function serveUpgrades(upstream: Server): void {
  upstream.on("upgrade", (request, socket) => {
    upgradeHeaders = request.headers
    const accept = createHash("sha1")
      .update(`${String(request.headers["sec-websocket-key"])}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
      .digest("base64")
    const headers = {
      ...HOSTILE,
      Upgrade: "websocket",
      Connection: "Upgrade",
      "Sec-WebSocket-Accept": accept,
      "Sec-WebSocket-Protocol": "pty.v1",
    }
    const lines = Object.entries(headers).map(([name, value]) => `${name}: ${value}`)
    socket.write(`HTTP/1.1 101 Switching Protocols\r\n${lines.join("\r\n")}\r\n\r\n`)
    socket.on("error", () => {})
    socket.on("data", (frame: Buffer) => {
      if ((frame[0]! & 0x0f) !== 1) {
        socket.end()
        return
      }
      const length = frame[1]! & 0x7f
      const mask = frame.subarray(2, 6)
      const text = frame.subarray(6, 6 + length).map((byte, i) => byte ^ mask[i % 4]!)
      const reply = Buffer.concat([Buffer.from("echo:"), text])
      socket.write(Buffer.concat([Buffer.from([0x81, reply.length]), reply]))
    })
  })
}

beforeAll(async () => {
  mkdirSync(outDir, { recursive: true })
  const build = spawnSync(
    "bun",
    [
      "build",
      join(import.meta.dirname, "fixture", "forward-worker.ts"),
      "--outdir",
      outDir,
      "--target",
      "browser",
      "--format",
      "esm",
      "--external",
      "cloudflare:workers",
    ],
    { cwd: repoRoot, encoding: "utf8" },
  )
  expect(build.status, build.stderr).toBe(0)

  const upstream = createServer((request, response) => {
    if (request.url === "/gzip") {
      response.writeHead(200, { ...HOSTILE, "content-type": "text/plain", "content-encoding": "gzip" })
      response.end(gzipSync("readable"))
      return
    }
    if (request.url === "/odd") {
      // Node refuses to write this reason phrase, so it goes straight to the socket.
      request.socket.end("HTTP/1.1 200 a\tb\x01c\r\ncontent-length: 3\r\nconnection: close\r\n\r\nodd")
      return
    }
    if (request.url === "/sse") {
      // One event, then silence until the connection closes.
      sseClosed = new Promise((resolve) => response.on("close", resolve))
      response.writeHead(200, { ...HOSTILE, "content-type": "text/event-stream", etag: '"v1"' })
      response.write("data: 1\n\n")
      return
    }
    const chunks: Array<Buffer> = []
    request.on("data", (chunk: Buffer) => chunks.push(chunk))
    request.on("end", () => {
      const { authorization, cookie } = request.headers
      response.writeHead(200, { "content-type": "application/json" })
      response.end(JSON.stringify({ body: Buffer.concat(chunks).toString(), authorization, cookie }))
    })
  })
  serveUpgrades(upstream)
  await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve))
  server = upstream

  mf = new Miniflare({
    modules: true,
    scriptPath: join(outDir, "forward-worker.js"),
    compatibilityDate: "2026-07-01",
    bindings: { UPSTREAM: `http://127.0.0.1:${(upstream.address() as AddressInfo).port}` },
  })
  base = await mf.ready
}, 30_000)

afterAll(async () => {
  await mf?.dispose()
  server?.closeAllConnections()
  server?.close()
})

describe("HeraHttp.forward on workerd", () => {
  // admits: integration: only workerd shows that a rebuilt 101 keeps its socket, and that the
  // upstream's handshake headers were filtered on the way.
  test("relays an upgrade: frames flow both ways and no hostile header passes", async () => {
    const response = await mf!.dispatchFetch("http://smoke/ws", {
      headers: { upgrade: "websocket", "sec-websocket-protocol": "pty.v1", cookie: "a=1" },
    })

    expect(response.status).toBe(101)
    expect(response.headers.get("sec-websocket-protocol")).toBe("pty.v1")
    expect(response.headers.get("cache-control")).toBe("no-store")
    for (const name of Object.keys(HOSTILE)) expect(response.headers.get(name), name).toBeNull()
    expect(upgradeHeaders).toMatchObject({ authorization: "Bearer upstream" })
    expect(upgradeHeaders.cookie).toBeUndefined()

    const socket = response.webSocket!
    const echoed = new Promise<string>((resolve) => {
      socket.addEventListener("message", (event) => resolve(String(event.data)))
    })
    socket.accept()
    socket.send("ping")
    expect(await echoed).toBe("echo:ping")
    socket.close()
  })

  // admits: integration: workerd stops a request's code after a 101, so only the runtime shows that
  // holding the request open lets the signal close the relayed socket.
  test("closes a relayed socket when the signal aborts and the request is held open", async () => {
    const response = await mf!.dispatchFetch("http://smoke/ws-revoked", {
      headers: { upgrade: "websocket", "sec-websocket-protocol": "pty.v1" },
    })
    const socket = response.webSocket!
    const closed = new Promise<void>((resolve) => {
      socket.addEventListener("close", () => resolve())
      socket.addEventListener("error", () => resolve())
    })
    socket.accept()
    await closed
  })

  // admits: integration: an upstream picks its reason phrase, and workerd refuses to build a
  // `Response` with a control character in it.
  test("relays a reply whose reason phrase holds control characters", async () => {
    const response = await fetch(new URL("/odd", base), { headers: { "accept-encoding": "identity" } })
    expect([response.status, response.statusText, await response.text()]).toEqual([200, "OK", "odd"])
  })

  // admits: integration: a buffered body would never show its first event while the upstream is
  // silent, and only the runtime shows `signal` closing the upstream under a streaming body.
  test("relays an event stream as it arrives, and an aborted signal closes the upstream", async () => {
    const response = await fetch(new URL("/sse", base), { headers: { "accept-encoding": "identity" } })

    expect(response.headers.get("content-type")).toBe("text/event-stream")
    expect(response.headers.get("etag")).toBe('"v1"')
    for (const name of Object.keys(HOSTILE)) expect(response.headers.get(name), name).toBeNull()
    const reader = response.body!.getReader()
    const first = await reader.read()
    expect(Buffer.from(first.value!).toString()).toBe("data: 1\n\n")
    await sseClosed
    await reader.cancel().catch(() => {})
  })

  // admits: integration: dropping `content-encoding` is right only if the runtime decoded the body.
  test("relays a gzip reply readable", async () => {
    const response = await fetch(new URL("/gzip", base), { headers: { "accept-encoding": "identity" } })
    expect(response.headers.get("content-encoding")).toBeNull()
    expect(await response.text()).toBe("readable")
  })

  // admits: integration: a partly read, re-prefixed stream must reach the upstream whole.
  test("sends a re-prefixed request body whole, with the caller's credential", async () => {
    const response = await fetch(new URL("/push", base), {
      method: "POST",
      body: "payload",
      headers: { authorization: "Bearer client", cookie: "a=1" },
    })
    expect(await response.json()).toEqual({ body: "checked|payload", authorization: "Bearer upstream" })
  })
})
