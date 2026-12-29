import { spawnSync } from "node:child_process"
import { mkdirSync } from "node:fs"
import { join } from "node:path"
import { Miniflare } from "miniflare"
import { afterAll, beforeAll, expect, test } from "vitest"

/** HeraDurableCache on workerd's own SQLite, over a real reset of the object. */
const repoRoot = join(import.meta.dirname, "..", "..")
const outDir = join(repoRoot, "data", "scratch", "workerd-durable-cache")

let up = true
let mf: Miniflare | undefined

beforeAll(async () => {
  mkdirSync(outDir, { recursive: true })
  const build = spawnSync(
    "bun",
    [
      "build",
      join(import.meta.dirname, "fixture", "durable-cache-worker.ts"),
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
    scriptPath: join(outDir, "durable-cache-worker.js"),
    compatibilityDate: "2026-07-01",
    durableObjects: { ORG: { className: "CacheOrg", useSQLite: true } },
    outboundService: () => new Response(up ? "pro" : "down", { status: up ? 200 : 503 }),
  })
  await mf.ready
}, 30_000)

afterAll(async () => {
  await mf?.dispose()
})

async function call<A>(path: string): Promise<A> {
  const response = await mf!.dispatchFetch(`http://cache${path}`)
  const body = await response.text()
  expect(response.status, body).toBe(200)
  return JSON.parse(body) as A
}
type Observed = { readonly born: string; readonly table: boolean }

// admits: boundary-io: a value that dies with the instance, or a purge that leaves its table; only workerd resets an object over its own SQLite
test("a stored value answers an outage on a new instance, until a purge empties the object", async () => {
  const before = await call<Observed>("/observe")
  expect(before.table).toBe(false)
  expect(await call("/read")).toBe("pro")
  await call("/evict")
  up = false
  expect(await call("/read")).toBe("pro")
  const after = await call<Observed>("/observe")
  expect(after.table).toBe(true)
  expect(after.born).not.toBe(before.born)

  await call("/purge")
  await new Promise((resolve) => setTimeout(resolve, 100))
  expect(await call("/read")).toBe("failed: unavailable")
  expect((await call<Observed>("/observe")).table).toBe(false)
}, 20_000)

type Frames = ReadonlyArray<{ readonly rowsRead: number; readonly hot: boolean }>

// admits: boundary-io: a write whose count turns every new key into a hot-query line at the default cap; only workerd reports the rows a statement scanned
test("a write to a full namespace counts it for a new key only, and stays under the hot-query bound", async () => {
  const { refreshed, added, rows } = await call<{ refreshed: Frames; added: Frames; rows: number }>("/full")
  expect(rows).toBe(200)
  expect(refreshed).toEqual([expect.objectContaining({ hot: false })])
  expect(refreshed[0]!.rowsRead).toBeLessThan(10)
  expect(added).toEqual([expect.objectContaining({ hot: false })])
  expect(added[0]!.rowsRead).toBeGreaterThan(200)
}, 20_000)
