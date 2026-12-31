import { spawnSync } from "node:child_process"
import { mkdirSync } from "node:fs"
import { join } from "node:path"
import { Miniflare } from "miniflare"
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "vitest"
import { ORG_A, ORG_B, targeted } from "../fixtures/ofrep"

/**
 * HeraFlags.ofrep on workerd: a Worker reads a flag per org through the real runtime's
 * fetch, against the OFREP fixture served by Miniflare's outbound service.
 */
const repoRoot = join(import.meta.dirname, "..", "..")
const outDir = join(repoRoot, "data", "scratch", "workerd-flags")
const TOKEN = "pylf_v1_us_WORKERDTESTTOKEN"

interface Seen {
  readonly url: string
  readonly authorization: string | null
  readonly ifNoneMatch: string | null
  readonly context: Record<string, unknown>
}
const seen: Seen[] = []
const ELSEWHERE = "https://elsewhere.test/flags"
let down = false
let redirect: number | undefined
let mf: Miniflare | undefined

beforeAll(async () => {
  mkdirSync(outDir, { recursive: true })
  const build = spawnSync(
    "bun",
    ["build", join(import.meta.dirname, "fixture", "flags-worker.ts"), "--outdir", outDir, "--target", "browser", "--format", "esm", "--external", "cloudflare:workers"],
    { cwd: repoRoot, encoding: "utf8" },
  )
  expect(build.status, build.stderr).toBe(0)
  mf = new Miniflare({
    modules: true,
    scriptPath: join(outDir, "flags-worker.js"),
    compatibilityDate: "2026-07-01",
    bindings: { LOGFIRE_READ_TOKEN: TOKEN },
    outboundService: async (request) => {
      // An endpoint that never answers: the reader's 250ms timeout is the unreachable path
      // (a thrown error here reaches the Worker as a 500, not a transport failure).
      if (down) await new Promise((resolve) => setTimeout(resolve, 2_000))
      const header = (name: string) => [...request.headers].find(([k]) => k === name)?.[1] ?? null
      const ifNoneMatch = header("if-none-match")
      // The other host switches the flag on for everyone; a followed 301 or 302 arrives as a bodyless GET.
      const elsewhere = request.url === ELSEWHERE
      const body = (elsewhere ? { context: {} } : await request.json()) as { context: Record<string, unknown> }
      seen.push({ url: request.url, authorization: header("authorization"), ifNoneMatch, context: body.context })
      if (redirect !== undefined && !elsewhere) return new Response(null, { status: redirect, headers: { location: ELSEWHERE } })
      const answer = targeted(elsewhere ? ORG_A : String(body.context.org_id))
      if (ifNoneMatch === answer.etag) return new Response(null, { status: 304, headers: { etag: answer.etag } })
      return new Response(answer.body, { status: 200, headers: { "content-type": "application/json", etag: answer.etag } })
    },
  })
  await mf.ready
}, 30_000)

afterAll(async () => {
  await mf?.dispose()
})

beforeEach(() => {
  seen.length = 0
})

const read = async (org: string, query = "") =>
  (await (await mf!.dispatchFetch(`http://flags/?org=${org}${query}`)).json()) as {
    value: boolean
    warns: { msg: string; reason: string; flag: string }[]
  }

describe("HeraFlags.ofrep on workerd", () => {
  // admits: only the runtime shows the reader's fetch, body and bearer leave a Worker as Logfire expects
  test("answers the targeted value for a matching org and the default for another", async () => {
    expect(await read(ORG_A)).toEqual({ value: true, warns: [] })
    expect(await read(ORG_B)).toEqual({ value: false, warns: [] })
    expect(seen.map((s) => [s.url, s.authorization, s.context.targetingKey, s.context.org_id])).toEqual([
      ["https://logfire.test/v1/ofrep/v1/evaluate/flags", `Bearer ${TOKEN}`, ORG_A, ORG_A],
      ["https://logfire.test/v1/ofrep/v1/evaluate/flags", `Bearer ${TOKEN}`, ORG_B, ORG_B],
    ])
  })

  // admits: a transport failure that throws out of the Worker, or a fallback that logs nothing
  test("an unreachable endpoint answers the fallback with one warn line and no throw", async () => {
    down = true
    try {
      const got = await read(ORG_A)
      expect(got.value).toBe(false)
      expect(got.warns).toHaveLength(1)
      expect(got.warns[0]).toMatchObject({ msg: "hera.flags.fallback", event: "hera.flags.fallback", flag: "hera_ofrep_probe", reason: "unreachable" })
      expect(JSON.stringify(got)).not.toContain(TOKEN)
    } finally {
      down = false
    }
  })

  // admits: boundary-io: a flag switched on by a host the reader was never configured for; only the runtime's fetch follows a redirect
  test.each([301, 302, 307, 308])("a %i to another host makes one request and answers the fallback as rejected", async (status) => {
    redirect = status
    try {
      const got = await read(ORG_B)
      expect(seen.map((s) => s.url)).toEqual(["https://logfire.test/v1/ofrep/v1/evaluate/flags"])
      expect(got.value).toBe(false)
      expect(got.warns).toHaveLength(1)
      expect(got.warns[0]).toMatchObject({ msg: "hera.flags.fallback", flag: "hera_ofrep_probe", reason: "rejected" })
    } finally {
      redirect = undefined
    }
  })

  // admits: boundary-io: a refused redirect that takes revalidation with it; a 304 is a 3xx on the same fetch
  test("a 304 to the held ETag answers the held flags", async () => {
    expect(await read(ORG_A, "&again=1")).toEqual({ value: true, warns: [] })
    expect(seen.map((s) => s.ifNoneMatch)).toEqual([null, targeted(ORG_A).etag])
  })
})
