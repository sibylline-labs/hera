import { spawnSync } from "node:child_process"
import { mkdirSync } from "node:fs"
import { join } from "node:path"
import { Miniflare } from "miniflare"
import { afterAll, beforeAll, expect, test } from "vitest"

/** What a statement workerd's own SQLite refuses may say to a caller, over HTTP and over RPC. */
const repoRoot = join(import.meta.dirname, "..", "..")
const outDir = join(repoRoot, "data", "scratch", "workerd-storage-error")

let mf: Miniflare | undefined

beforeAll(async () => {
  mkdirSync(outDir, { recursive: true })
  const build = spawnSync(
    "bun",
    [
      "build",
      join(import.meta.dirname, "fixture", "storage-error-worker.ts"),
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
  mf = new Miniflare({
    modules: true,
    scriptPath: join(outDir, "storage-error-worker.js"),
    compatibilityDate: "2026-07-01",
    durableObjects: { LEDGER: { className: "Ledger", useSQLite: true } },
  })
  await mf.ready
}, 30_000)

afterAll(async () => {
  await mf?.dispose()
})

/** What SQLite wrote; the public message is Hera's own and says "SQLite" itself. */
const SQLITE_TEXT = /constraint|seen|member_id|jti/i

// admits: boundary-io: a refused statement naming its table and columns in a public reply; only workerd's SQLite writes that text
test("a refused statement answers 500 with no SQLite text, and its text stays on the object's log line", async () => {
  const http = await mf!.dispatchFetch("http://ledger/spend", { method: "POST" })
  const body = await http.text()
  expect(http.status, body).toBe(500)
  expect(body).not.toMatch(SQLITE_TEXT)
  expect(JSON.parse(body)).toMatchObject({ code: "internal_error", fields: { operation: "exec" } })

  const rpc = await (await mf!.dispatchFetch("http://ledger/rpc")).text()
  expect(rpc).not.toMatch(SQLITE_TEXT)
  expect(JSON.parse(rpc)).toMatchObject({ ok: false, status: 500, code: "internal_error", fields: { operation: "exec" } })

  const lines = await (await mf!.dispatchFetch("http://ledger/lines")).text()
  expect(lines).toContain("UNIQUE constraint failed: seen.member_id, seen.jti")
})
