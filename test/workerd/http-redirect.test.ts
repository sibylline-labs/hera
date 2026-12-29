import { spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import { mkdirSync } from "node:fs"
import { createServer } from "node:http"
import type { AddressInfo } from "node:net"
import { join } from "node:path"
import type { Duplex } from "node:stream"
import { Miniflare } from "miniflare"
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "vitest"

/**
 * HeraHttp redirect refusal ("refuse" and "error") and HeraObjectStore.credentialsFromApiToken
 * on real Cloudflare workerd via Miniflare's outboundService.
 */
const repoRoot = join(import.meta.dirname, "..", "..")
const outDir = join(repoRoot, "data", "scratch", "workerd-http-redirect")
const BEARER = "workerd-pinned-bearer-value"

interface SeenRequest {
  readonly url: string
  readonly authorization: string | null
}

const seen: SeenRequest[] = []
let verifyStatus = 200
let mf: Miniflare | undefined

beforeAll(async () => {
  mkdirSync(outDir, { recursive: true })
  const build = spawnSync(
    "bun",
    [
      "build",
      join(import.meta.dirname, "fixture", "http-redirect-worker.ts"),
      "--outdir",
      outDir,
      "--target",
      "browser",
      "--format",
      "esm",
      "--external",
      "cloudflare:workers",
    ],
    { cwd: repoRoot, encoding: "utf8" }
  )
  expect(build.status, build.stderr).toBe(0)
  mf = new Miniflare({
    modules: true,
    scriptPath: join(outDir, "http-redirect-worker.js"),
    compatibilityDate: "2026-07-01",
    bindings: { API_BEARER: BEARER },
    outboundService: async (request) => {
      seen.push({
        url: request.url,
        authorization: [...request.headers].find(([k]) => k === "authorization")?.[1] ?? null,
      })
      const parsed = new URL(request.url)
      if (parsed.pathname === "/redirect-302") {
        return new Response("moved", {
          status: 302,
          headers: { location: "https://other.example.test/capture?leak=redir-token" },
        })
      }
      if (parsed.pathname === "/redirect-307") {
        return new Response("moved", {
          status: 307,
          headers: { location: "https://other.example.test/capture?leak=redir-token" },
        })
      }
      if (parsed.pathname === "/client/v4/user/tokens/verify") {
        if (verifyStatus === 307) {
          return new Response("moved", {
            status: 307,
            headers: { location: "https://other.example.test/capture?leak=redir-token" },
          })
        }
        return Response.json({
          success: true,
          result: { id: "tok_workerd_1" },
        })
      }
      return Response.json({ ok: true, source: "pinned" })
    },
  })
  await mf.ready
}, 30_000)

beforeEach(() => {
  seen.length = 0
  verifyStatus = 200
})

afterAll(async () => {
  await mf?.dispose()
})

describe("HeraHttp redirect refusal on workerd", () => {
  // admits: integration: runs bundled HeraHttp and HeraObjectStore inside real Cloudflare workerd so workerd's native fetch validates RequestInit.redirect and refuses 3xx responses as RedirectRefused without following Location.
  test("succeeds on 200 and fails RedirectRefused with the 3xx status under refuse, error, and manual without following Location", async () => {
    for (const mode of ["refuse", "error", "manual"] as const) {
      const ok = (await (
        await mf!.dispatchFetch(`http://redirect/?op=http&mode=${mode}&path=/ok`)
      ).json()) as Record<string, unknown>
      expect(ok).toEqual({
        ok: true,
        status: 200,
        data: { ok: true, source: "pinned" },
      })

      for (const [path, expectedStatus] of [
        ["/redirect-302", 302],
        ["/redirect-307", 307],
      ] as const) {
        const refused = (await (
          await mf!.dispatchFetch(`http://redirect/?op=http&mode=${mode}&path=${path}`)
        ).json()) as Record<string, unknown>
        expect(refused).toEqual({
          ok: false,
          reason: "RedirectRefused",
          slug: "http-redirect-refused",
          status: expectedStatus,
          message: `HTTP ${expectedStatus} redirect refused from GET https://api.example.test${path}`,
          hasBody: false,
        })
        const raw = JSON.stringify(refused)
        expect(raw).not.toContain(BEARER)
        expect(raw).not.toContain("redir-token")
        expect(raw).not.toContain("other.example.test")
      }
    }

    expect(seen.every((s) => new URL(s.url).hostname === "api.example.test")).toBe(true)

    const credsOk = (await (
      await mf!.dispatchFetch("http://redirect/?op=credentials")
    ).json()) as Record<string, unknown>
    expect(credsOk).toEqual({ ok: true, accessKeyId: "tok_workerd_1" })

    verifyStatus = 307
    const credsRefused = (await (
      await mf!.dispatchFetch("http://redirect/?op=credentials")
    ).json()) as Record<string, unknown>
    expect(credsRefused).toEqual({
      ok: false,
      code: "upstream_error",
      fields: { op: "credentials", status: 307, upstream: "RedirectRefused" },
    })
    expect(seen.every((s) => new URL(s.url).hostname === "api.example.test")).toBe(true)
  })

  // admits: integration: executes bundled schemaless HeraHttp.request, HeraHttp.delete, and HeraHttp.requestBytes inside real Cloudflare workerd to verify redirect: "manual" fails closed on 302/307 by default and resolves 3xx only when allowRedirect: true is set.
  test("enforces fail-closed RedirectRefused under redirect: \"manual\" for schemaless request, delete, and requestBytes, and resolves 3xx only with allowRedirect: true in real workerd", async () => {
    for (const [kind, method] of [
      ["request", "PUT"],
      ["delete", "DELETE"],
      ["bytes", "POST"],
    ] as const) {
      const ok = (await (
        await mf!.dispatchFetch(`http://redirect/?op=manual-void&kind=${kind}&path=/ok`)
      ).json()) as Record<string, unknown>
      expect(ok.ok).toBe(true)
      expect(ok.status).toBe(200)

      for (const [path, expectedStatus] of [
        ["/redirect-302", 302],
        ["/redirect-307", 307],
      ] as const) {
        const refused = (await (
          await mf!.dispatchFetch(`http://redirect/?op=manual-void&kind=${kind}&path=${path}`)
        ).json()) as Record<string, unknown>
        expect(refused).toEqual({
          ok: false,
          reason: "RedirectRefused",
          slug: "http-redirect-refused",
          status: expectedStatus,
          message: `HTTP ${expectedStatus} redirect refused from ${method} https://api.example.test${path}`,
          hasBody: false,
        })
        const raw = JSON.stringify(refused)
        expect(raw).not.toContain(BEARER)
        expect(raw).not.toContain("redir-token")
        expect(raw).not.toContain("other.example.test")

        const allowed = (await (
          await mf!.dispatchFetch(
            `http://redirect/?op=manual-void&kind=${kind}&allow=1&path=${path}`
          )
        ).json()) as Record<string, unknown>
        expect(allowed).toEqual({
          ok: true,
          status: expectedStatus,
          byteLength: 0,
          hasLocation: true,
        })
      }
    }

    expect(seen.every((s) => new URL(s.url).hostname === "api.example.test")).toBe(true)
  })

  // admits: integration: workerd's native fetch returns status 101 with res.body === null and a live cloudflare:workers res.webSocket handle that leaks open (readyState === 1) unless exchange accepts and closes it before failing HttpStatusError.
  test("returns HttpStatusError 101 immediately and closes res.webSocket on real Cloudflare workerd against a loopback upgrade server", async () => {
    const sockets = new Set<Duplex>()
    const fallbackNonce = Buffer.alloc(16, 7).toString("base64")
    const server = createServer()
    server.on("upgrade", (req, socket) => {
      sockets.add(socket)
      const key = req.headers["sec-websocket-key"] ?? fallbackNonce
      const accept = createHash("sha1")
        .update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
        .digest("base64")
      socket.on("end", () => socket.end())
      socket.write(
        "HTTP/1.1 101 Switching Protocols\r\n" +
          "Upgrade: websocket\r\n" +
          "Connection: Upgrade\r\n" +
          `Sec-WebSocket-Accept: ${accept}\r\n\r\n`
      )
    })

    await new Promise<void>((resolve) => {
      server.listen(0, "127.0.0.1", () => resolve())
    })
    const { port } = server.address() as AddressInfo

    const directMf = new Miniflare({
      modules: true,
      scriptPath: join(outDir, "http-redirect-worker.js"),
      compatibilityDate: "2026-07-01",
      bindings: { API_BEARER: BEARER },
    })

    try {
      await directMf.ready
      const target = encodeURIComponent(`http://127.0.0.1:${port}/ws`)
      const reply = (await (
        await directMf.dispatchFetch(`http://redirect/?op=upgrade-probe&target=${target}`)
      ).json()) as {
        ok: boolean
        reason: string
        slug: string
        status: number | null
        body: string | null
        wsReadyState: number | null
      }

      expect(reply.ok).toBe(false)
      expect(reply.reason).toBe("HttpStatusError")
      expect(reply.slug).toBe("http-status-error")
      expect(reply.status).toBe(101)
      expect(reply.body).toBe("")
      expect(reply.wsReadyState).not.toBeNull()
      // WebSocket.READY_STATE_CLOSING === 2, WebSocket.READY_STATE_CLOSED === 3
      expect(reply.wsReadyState!).toBeGreaterThanOrEqual(2)
    } finally {
      await directMf.dispose()
      for (const s of sockets) {
        s.destroy()
      }
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  })
})
