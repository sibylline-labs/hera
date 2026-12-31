import { spawnSync } from "node:child_process"
import { mkdirSync } from "node:fs"
import { join } from "node:path"
import { Miniflare } from "miniflare"
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "vitest"

/**
 * HeraConfig.managedVariables on workerd: a Worker reads a variable through the real runtime's
 * fetch, against a Logfire stand-in served by Miniflare's outbound service.
 */
const repoRoot = join(import.meta.dirname, "..", "..")
const outDir = join(repoRoot, "data", "scratch", "workerd-managed-variables")
const VARIABLE = "https://logfire.test/v1/variables/hera_probe/"
const ELSEWHERE = "https://elsewhere.test/variable"
const seen: string[] = []
let redirect: number | undefined
let mf: Miniflare | undefined

beforeAll(async () => {
  mkdirSync(outDir, { recursive: true })
  const build = spawnSync(
    "bun",
    ["build", join(import.meta.dirname, "fixture", "managed-variables-worker.ts"), "--outdir", outDir, "--target", "browser", "--format", "esm", "--external", "cloudflare:workers"],
    { cwd: repoRoot, encoding: "utf8" },
  )
  expect(build.status, build.stderr).toBe(0)
  mf = new Miniflare({
    modules: true,
    scriptPath: join(outDir, "managed-variables-worker.js"),
    compatibilityDate: "2026-07-01",
    bindings: { LOGFIRE_READ_TOKEN: "pylf_v1_us_WORKERDTESTTOKEN" },
    outboundService: (request) => {
      seen.push(`${request.method} ${request.url}`)
      if (redirect !== undefined && request.url !== ELSEWHERE) {
        return new Response(null, { status: redirect, headers: { location: ELSEWHERE } })
      }
      // Both hosts hold the variable as true; the caller's fallback is false.
      return Response.json({ latest_version: { serialized_value: "true" } })
    },
  })
  await mf.ready
}, 30_000)

afterAll(async () => {
  await mf?.dispose()
})

beforeEach(() => {
  seen.length = 0
  redirect = undefined
})

const read = async () => (await mf!.dispatchFetch("http://variables/")).json()

describe("HeraConfig.managedVariables on workerd", () => {
  // admits: boundary-io: a value set by a host the reader was never configured for; only the runtime's fetch follows a redirect
  test.each([301, 302, 307, 308])("a %i to another host makes one request and answers the fallback as rejected", async (status) => {
    expect(await read()).toEqual({ value: true, source: "variable" })
    seen.length = 0
    redirect = status
    expect(await read()).toEqual({ value: false, source: "fallback", reason: "rejected" })
    expect(seen).toEqual([`GET ${VARIABLE}`])
  })
})
