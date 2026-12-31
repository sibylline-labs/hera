import { spawnSync } from "node:child_process"
import { mkdirSync } from "node:fs"
import { join } from "node:path"
import { expect } from "vitest"

const repoRoot = join(import.meta.dirname, "..", "..")

/** Bundles workers under `fixture/` into `outDir` for Miniflare. `cloudflare:workers` is always external. */
export function bundleWorkerFixtures(entries: ReadonlyArray<string>, outDir: string, options?: { readonly external?: ReadonlyArray<string> }): void {
  mkdirSync(outDir, { recursive: true })
  const external = ["cloudflare:workers", ...(options?.external ?? [])].flatMap((name) => ["--external", name])
  const build = spawnSync(
    "bun",
    ["build", ...entries.map((entry) => join(import.meta.dirname, "fixture", entry)), "--outdir", outDir, "--target", "browser", "--format", "esm", ...external],
    { cwd: repoRoot, encoding: "utf8" },
  )
  expect(build.status, build.stderr).toBe(0)
}
