import { spawnSync } from "node:child_process"
import { mkdirSync } from "node:fs"
import { join } from "node:path"
import { Miniflare } from "miniflare"
import { afterAll, beforeAll, describe, expect, test } from "vitest"

const repoRoot = join(import.meta.dirname, "..", "..")
const outDir = join(repoRoot, "data", "scratch", "workerd-websocket")

let mf: Miniflare | undefined

beforeAll(async () => {
  mkdirSync(outDir, { recursive: true })
  const build = spawnSync(
    "bun",
    [
      "build",
      join(import.meta.dirname, "fixture", "websocket-worker.ts"),
      "--outdir",
      outDir,
      "--target",
      "browser",
      "--format",
      "esm",
    ],
    { cwd: repoRoot, encoding: "utf8" },
  )
  expect(build.status, build.stderr).toBe(0)
  mf = new Miniflare({
    modules: true,
    scriptPath: join(outDir, "websocket-worker.js"),
    compatibilityDate: "2026-07-01",
    name: "client",
    serviceBindings: { SELF: "client" },
  })
  await mf.ready
}, 30_000)

afterAll(async () => {
  await mf?.dispose()
})

const call = async (path: string) => (await mf!.dispatchFetch(`http://smoke${path}`)).json()

describe("HeraWebSocket.session on workerd", () => {
  // admits: boundary-io: only the runtime shows its frame types and that the socket outlives the upgrade
  test("opens with a subprotocol and reads binary and text frames", async () => {
    expect(await call("/ok")).toEqual({ protocol: "v2", frames: ["bytes:ping", "text:ping"] })
  })

  // admits: boundary-io: the runtime's close event arrives behind Blob frames still being read
  test("fails a peer close before done", async () => {
    expect(await call("/closed")).toEqual({ slug: "ws-closed-early" })
  })

  // admits: boundary-io: a refused upgrade has no socket on the runtime's Response
  test("refuses a non-101 reply", async () => {
    expect(await call("/deny")).toEqual({ slug: "ws-upgrade-refused", status: 403 })
  })
})
