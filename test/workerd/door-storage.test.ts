import { spawnSync } from "node:child_process"
import { mkdirSync } from "node:fs"
import { join } from "node:path"
import { Miniflare } from "miniflare"
import { afterAll, beforeAll, expect, test } from "vitest"

/** Door storage declarations on workerd's own SQLite, over a real purge and reset of the object. */
const repoRoot = join(import.meta.dirname, "..", "..")
const outDir = join(repoRoot, "data", "scratch", "workerd-door-storage")

let mf: Miniflare | undefined

beforeAll(async () => {
  mkdirSync(outDir, { recursive: true })
  const build = spawnSync(
    "bun",
    [
      "build",
      join(import.meta.dirname, "fixture", "door-storage-worker.ts"),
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
    scriptPath: join(outDir, "door-storage-worker.js"),
    compatibilityDate: "2026-07-01",
    durableObjects: {
      ORG: { className: "DoorOrg", useSQLite: true },
      LEDGER: { className: "PurgeLedger", useSQLite: true },
    },
  })
  await mf.ready
}, 30_000)

afterAll(async () => {
  await mf?.dispose()
})

async function call<A>(path: string): Promise<A> {
  const response = await mf!.dispatchFetch(`http://door${path}`)
  const body = await response.text()
  expect(response.status, body).toBe(200)
  return JSON.parse(body) as A
}
type Observed = { readonly born: string; readonly tables: number }

// admits: boundary-io: a door that re-creates storage on a purged object's next instance; only workerd resets an object over its own SQLite
test("only a creating door creates storage, before the first write and after a purge", async () => {
  expect(await call("/read")).toBe("not_found")
  expect(await call("/undeclared")).toBe("refused")
  const fresh = await call<Observed>("/observe")
  expect(fresh.tables).toBe(0)

  expect(await call("/provision")).toBe("provisioned")
  expect(await call("/read")).toBe(1)
  expect(await call("/undeclared")).toBe("ran")

  await call("/purge")
  await new Promise((resolve) => setTimeout(resolve, 100))
  expect(await call("/read")).toBe("not_found")
  expect(await call("/undeclared")).toBe("refused")
  const purged = await call<Observed>("/observe")
  expect(purged.tables).toBe(0)
  expect(purged.born).not.toBe(fresh.born)
}, 20_000)

// admits: boundary-io: the reset cutting off the RPC `afterPurge` makes, or that RPC leaving before the delete; only workerd has both
test("afterPurge reaches another object once the storage is gone, and the purge still answers", async () => {
  const before = await call<ReadonlyArray<number>>("/noted")
  expect(await call("/provision")).toBe("provisioned")
  await call("/purge")
  expect(await call("/noted")).toEqual([...before, 0])
  // Under the hook's 10 s limit: an RPC promise that is never seen to settle fails here.
}, 5_000)
