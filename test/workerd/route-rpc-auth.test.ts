import { spawnSync } from "node:child_process"
import { mkdirSync } from "node:fs"
import { join } from "node:path"
import { Miniflare } from "miniflare"
import { afterAll, beforeAll, describe, expect, test } from "vitest"

/**
 * `resolveAuth` over a service binding on workerd, where an un-awaited RPC call is a callable proxy:
 * no `Promise` instance, and `Effect.isEffect` answers true for it.
 */
const repoRoot = join(import.meta.dirname, "..", "..")
const outDir = join(repoRoot, "data", "scratch", "workerd-route-rpc-auth")

let mf: Miniflare | undefined

beforeAll(async () => {
  mkdirSync(outDir, { recursive: true })
  const build = spawnSync(
    "bun",
    ["build", join(import.meta.dirname, "fixture", "route-rpc-auth-worker.ts"), "--outdir", outDir, "--target", "browser",
      "--format", "esm", "--external", "cloudflare:workers"],
    { cwd: repoRoot, encoding: "utf8" },
  )
  expect(build.status, build.stderr).toBe(0)
  mf = new Miniflare({
    name: "api",
    modules: true,
    scriptPath: join(outDir, "route-rpc-auth-worker.js"),
    compatibilityDate: "2026-07-01",
    serviceBindings: { AUTH: { name: "api", entrypoint: "Auth" } },
  })
  await mf.ready
}, 30_000)

afterAll(async () => {
  await mf?.dispose()
})

async function answer(path: string, credential: string) {
  const res = await mf!.dispatchFetch(`http://api${path}`, { headers: { "x-credential": credential }, signal: AbortSignal.timeout(5_000) })
  const { request_id: _, ...body } = (await res.json()) as Record<string, unknown>
  return { status: res.status, body }
}

describe("resolveAuth answering a Workers RPC promise", () => {
  // admits: integration: only workerd's RPC proxy passes `Effect.isEffect`, so no type or in-process promise shows the resolver run as an Effect
  test.each([
    ["good", 200],
    ["none", 401],
    ["boom", 401],
  ])("%s answers %i, as an async resolver does", async (credential, status) => {
    const direct = await answer("/direct", credential)
    expect(direct.status, JSON.stringify(direct.body)).toBe(status)
    expect(direct).toEqual(await answer("/async", credential))
  })
})
