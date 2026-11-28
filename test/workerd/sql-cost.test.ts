import { spawnSync } from "node:child_process"
import { mkdirSync } from "node:fs"
import { join } from "node:path"
import { Miniflare } from "miniflare"
import { afterAll, beforeAll, describe, expect, test } from "vitest"

/**
 * `hera.sql_hot_query` on workerd's own SQLite cursor. The node harness reports a statement's
 * returned rows as `rowsRead`; only workerd reports the rows it scanned, which is what the meter
 * thresholds are for.
 */
const repoRoot = join(import.meta.dirname, "..", "..")
const outDir = join(repoRoot, "data", "scratch", "workerd-sql-cost")
const orgName = "org:01ARZ3NDEKTSV4RRFFQ69G5FAV"

let mf: Miniflare | undefined

beforeAll(async () => {
  mkdirSync(outDir, { recursive: true })
  const build = spawnSync(
    "bun",
    [
      "build",
      join(import.meta.dirname, "fixture", "sql-cost-worker.ts"),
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
    scriptPath: join(outDir, "sql-cost-worker.js"),
    compatibilityDate: "2026-07-01",
    durableObjects: { ORG: { className: "Org", useSQLite: true } },
  })
  await mf.ready
}, 30_000)

afterAll(async () => {
  await mf?.dispose()
})

describe("hera.sql_hot_query on workerd", () => {
  // admits: boundary-io: only workerd's cursor reports scanned rows; a one-row COUNT(*) over 300 rows
  // must meter as hot, which the node fake (returned rows) cannot show.
  test("a one-row COUNT(*) over 300 rows meters its scanned rows and writes a literal-free warn", async () => {
    const response = await mf!.dispatchFetch(`http://sql-cost/?name=${encodeURIComponent(orgName)}`)
    const body = await response.text()
    expect(response.status, body).toBe(200)
    const observed = JSON.parse(body) as {
      readonly samples: ReadonlyArray<{ readonly op: string; readonly rowsRead: number; readonly hot: boolean }>
      readonly lines: ReadonlyArray<string>
    }

    expect(observed.samples).toHaveLength(1)
    expect(observed.samples[0]!.op).toBe("query")
    expect(observed.samples[0]!.rowsRead).toBeGreaterThanOrEqual(300)
    expect(observed.samples[0]!.hot).toBe(true)
    expect(observed.lines).toHaveLength(1)
    const line = JSON.parse(observed.lines[0]!) as Record<string, unknown>
    expect(line.msg).toBe("hera.sql_hot_query")
    expect(line.sql_shape).toBe("SELECT COUNT(*) AS n FROM notes WHERE body LIKE ?")
    expect(observed.lines[0]).not.toContain("jane@example.com")
  })
})
