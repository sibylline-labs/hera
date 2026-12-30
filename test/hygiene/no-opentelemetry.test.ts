import * as fs from "node:fs"
import { builtinModules } from "node:module"
import * as path from "node:path"
import { build } from "esbuild"
import { describe, expect, it } from "vitest"

/**
 * hera's telemetry is pure TypeScript over Effect and fetch, so a consumer's Worker never carries
 * OpenTelemetry. The optional peer `agents` installs `@opentelemetry/api` for its own observability
 * entry, which hera does not import; the SDK is installed at no level.
 */
const REPO_ROOT = path.resolve(import.meta.dirname, "../..")
const OTEL = "@opentelemetry/"

type DependencyMap = Readonly<Record<string, string>>
const manifest = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, "package.json"), "utf8")) as Readonly<
  Record<"dependencies" | "devDependencies" | "peerDependencies" | "optionalDependencies", DependencyMap | undefined>
>
const lock = fs.readFileSync(path.join(REPO_ROOT, "bun.lock"), "utf8")

describe("no OpenTelemetry packages", () => {
  // admits: a manifest is JSON, so no type or ast-grep rule sees a dependency re-added by hand.
  it("declares no @opentelemetry/* package in any dependency map", () => {
    const declared = (["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"] as const).flatMap(
      (field) => Object.keys(manifest[field] ?? {}).filter((name) => name.startsWith(OTEL)).map((name) => `${field}: ${name}`)
    )
    expect(declared).toEqual([])
  })

  // admits: a transitive install (a dependency that pulls the SDK) shows only in the lockfile; vitest's optional-peer mention is not a package entry.
  it("resolves no @opentelemetry/* package in bun.lock but the API `agents` depends on", () => {
    const entries = [...lock.matchAll(/^\s+"((?:[^"]+\/)?@opentelemetry\/[^"]+)": \["/gm)].map((match) => match[1])
    expect(entries).toEqual(["@opentelemetry/api"])
  })

  // admits: boundary-io: an import path in `agents` that starts to reach its installed OpenTelemetry API; only the bundler's own module graph shows it.
  it("bundles no @opentelemetry/* module into a Worker that uses the agent plane", async () => {
    const { metafile } = await build({
      entryPoints: [path.join(REPO_ROOT, "src/server/agent/index.ts")],
      absWorkingDir: REPO_ROOT,
      bundle: true,
      write: false,
      metafile: true,
      format: "esm",
      platform: "neutral",
      conditions: ["workerd", "worker", "browser"],
      mainFields: ["module", "main"],
      external: ["cloudflare:workers", "node:*", ...builtinModules],
      logLevel: "error",
    })
    const inputs = Object.keys(metafile.inputs)
    expect(inputs.some((input) => input.includes("node_modules/agents/"))).toBe(true)
    expect(inputs.filter((input) => input.includes(OTEL))).toEqual([])
  })
})
