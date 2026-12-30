import { spawnSync } from "node:child_process"
import { mkdirSync } from "node:fs"
import { join } from "node:path"
import { Miniflare } from "miniflare"
import { expect } from "vitest"
import type { Params } from "./fixture/conformance/scenarios.js"

const repoRoot = join(import.meta.dirname, "..", "..")
const outDir = join(repoRoot, "data", "scratch", "workerd-conformance")
const POLL_DEADLINE_MS = 20_000

export interface Seen {
  readonly status: string
  readonly output?: unknown
  readonly error?: string
  readonly journal: ReadonlyArray<string>
  /** The platform's refusal of the operation just asked for. */
  readonly refused?: string
}

/** The conformance worker on workerd's Workflows engine. */
export async function startConformance() {
  mkdirSync(outDir, { recursive: true })
  const build = spawnSync(
    "bun",
    [
      "build",
      join(import.meta.dirname, "fixture", "conformance", "worker.ts"),
      "--outdir",
      outDir,
      "--target",
      "browser",
      "--format",
      "esm",
      "--external",
      "cloudflare:workers",
      "--external",
      "cloudflare:workflows",
    ],
    { cwd: repoRoot, encoding: "utf8" },
  )
  expect(build.status, build.stderr).toBe(0)
  const mf = new Miniflare({
    modules: true,
    scriptPath: join(outDir, "worker.js"),
    compatibilityDate: "2026-07-01",
    workflows: { FLOW: { name: "conformance-flow", className: "Flow" } },
  })
  await mf.ready

  const call = async (op: string, id: string, body: object = {}): Promise<Seen> => {
    const response = await mf.dispatchFetch(`http://flow/${op}?id=${id}`, { method: "POST", body: JSON.stringify(body) })
    const text = await response.text()
    expect(response.status, text).toBe(200)
    return JSON.parse(text) as Seen
  }
  const until = async (id: string, done: (seen: Seen) => boolean): Promise<Seen> => {
    const deadline = Date.now() + POLL_DEADLINE_MS
    let last = await call("status", id)
    while (!done(last) && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 50))
      last = await call("status", id)
    }
    expect(done(last), JSON.stringify(last)).toBe(true)
    return last
  }
  return {
    call,
    until,
    dispose: () => mf.dispose(),
    start: (id: string, params: Params) => call("create", id, { params }),
    send: (id: string, payload: unknown, type = "approve") => call("send", id, { type, payload }),
    interrupt: (id: string) => call("interrupt", id),
    settled: (id: string) => until(id, ({ status }) => ["complete", "errored", "terminated"].includes(status)),
    wrote: (id: string, count: number) => until(id, ({ journal }) => journal.length >= count),
    waiting: (id: string, count: number) =>
      until(id, ({ journal, status }) => journal.length >= count && ["running", "waiting"].includes(status)),
  }
}
