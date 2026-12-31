import { spawnSync } from "node:child_process"
import { mkdirSync } from "node:fs"
import { join } from "node:path"
import { Miniflare } from "miniflare"
import { afterAll, beforeAll, describe, expect, test } from "vitest"

/** `HeraMcp.serve` on workerd, the runtime its consumers deploy to. */
const repoRoot = join(import.meta.dirname, "..", "..")
const outDir = join(repoRoot, "data", "scratch", "workerd-mcp")

let mf: Miniflare | undefined

beforeAll(async () => {
  mkdirSync(outDir, { recursive: true })
  const build = spawnSync(
    "bun",
    ["build", join(import.meta.dirname, "fixture", "mcp-worker.ts"), "--outdir", outDir, "--target", "browser", "--format", "esm", "--external", "cloudflare:workers"],
    { cwd: repoRoot, encoding: "utf8" },
  )
  expect(build.status, build.stderr).toBe(0)
  mf = new Miniflare({ modules: true, scriptPath: join(outDir, "mcp-worker.js"), compatibilityDate: "2026-07-01" })
  await mf.ready
}, 60_000)

afterAll(async () => {
  await mf?.dispose()
})

const sha256 = async (text: string) =>
  [...new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)))].map((b) => b.toString(16).padStart(2, "0")).join("")

describe("HeraMcp.serve on workerd", () => {
  // admits: integration: workerd's Request body stream and Web Crypto are what a signature check reads;
  // only the runtime shows the bytes reach the tool unchanged for an older client.
  test("answers a 2025-11-25 handshake and hands a tool the body bytes it was sent", async () => {
    const headers = { "content-type": "application/json", accept: "application/json, text/event-stream", "mcp-protocol-version": "2025-11-25" }
    const init = await mf!.dispatchFetch("http://mcp.test/mcp", {
      method: "POST",
      headers,
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-11-25" } }),
    })
    expect(((await init.json()) as { result: { protocolVersion: string } }).result.protocolVersion).toBe("2025-11-25")

    const body = '{"jsonrpc": "2.0", "id": 2, "method": "tools/call", "params": {"name": "digest", "arguments": {}}}'
    const res = await mf!.dispatchFetch("http://mcp.test/mcp", { method: "POST", headers, body })
    expect(res.status).toBe(200)
    expect(res.headers.get("x-request-id")).toMatch(/^req_/)
    const json = (await res.json()) as { result: { structuredContent: { digest: string } } }
    expect(json.result.structuredContent.digest).toBe(await sha256(body))
  })
})
