import { spawnSync } from "node:child_process"
import { mkdirSync } from "node:fs"
import { join } from "node:path"
import { Miniflare, Response as MiniflareResponse } from "miniflare"
import { afterAll, beforeAll, describe, expect, test } from "vitest"

const repoRoot = join(import.meta.dirname, "..", "..")
const outDir = join(repoRoot, "data", "scratch", "workerd-streaming")
const encoder = new TextEncoder()
const event = (name: string) => encoder.encode(`data: ${name}\n\n`)

let mf: Miniflare | undefined
/** Sends the gated upstream's second event and ends it. */
let release = (): void => {}

const upstreams: Readonly<Record<string, () => Promise<MiniflareResponse>>> = {
  "/gated": async () => {
    const gate = new Promise<void>((resolve) => (release = resolve))
    return new MiniflareResponse(
      new ReadableStream<Uint8Array>({
        async start(out) {
          out.enqueue(event("one"))
          await gate
          out.enqueue(event("two"))
          out.close()
        },
      }),
      { headers: { "content-type": "text/event-stream" } }
    )
  },
  "/silent": async () => new MiniflareResponse(new ReadableStream<Uint8Array>({ start: (out) => out.enqueue(event("one")) })),
  "/late": () => new Promise((resolve) => setTimeout(() => resolve(new MiniflareResponse("late")), 2_000)),
}

beforeAll(async () => {
  mkdirSync(outDir, { recursive: true })
  const build = spawnSync(
    "bun",
    ["build", join(import.meta.dirname, "fixture", "streaming-worker.ts"), "--outdir", outDir, "--target", "browser", "--format", "esm", "--external", "cloudflare:workers"],
    { cwd: repoRoot, encoding: "utf8" },
  )
  expect(build.status, build.stderr).toBe(0)
  mf = new Miniflare({
    modules: true,
    scriptPath: join(outDir, "streaming-worker.js"),
    compatibilityDate: "2026-07-01",
    serviceBindings: { UPSTREAM: (request) => upstreams[new URL(request.url).pathname]!() },
  })
  await mf.ready
}, 30_000)

afterAll(async () => {
  await mf?.dispose()
})

describe("streaming through a createWorker public door on workerd", () => {
  // admits: integration: the upstream sends its second event only after the client has read the first, so a reply buffered anywhere between them never arrives; only workerd shows it
  test.each([
    ["a Response the handler builds", "/live", 203],
    ["a HeraHttp.stream reply passed on", "/relay", 200],
  ])("delivers %s event by event, with its status and content-type", async (_name, path, status) => {
    const response = await mf!.dispatchFetch(`http://live${path}`)
    expect([response.status, response.headers.get("content-type")]).toEqual([status, "text/event-stream"])
    expect(response.headers.get("x-request-id")).toBeTruthy()
    const reader = response.body!.getReader()
    expect((await reader.read()).value).toEqual(event("one"))
    release()
    expect((await reader.read()).value).toEqual(event("two"))
    expect((await reader.read()).done).toBe(true)
  })

  // admits: integration: workerd's own fetch, timers and body streams: a late reply and a silent one each end at their own deadline
  test("HeraHttp.stream enforces the header and the idle deadline apart", async () => {
    const outcome = async (path: string) => (await mf!.dispatchFetch(`http://live/?outcome=${path}`)).json()
    expect(await outcome("/late")).toEqual({ slug: "http-timeout", chunks: 0 })
    expect(await outcome("/silent")).toEqual({ slug: "http-idle-timeout", chunks: 1 })
  })
})
