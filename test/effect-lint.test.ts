import { spawnSync } from "node:child_process"
import * as path from "node:path"
import { describe, expect, it } from "vitest"
import { effectPolicyProblems } from "../scripts/effect-lint-policy.js"

const REPO_ROOT = path.resolve(import.meta.dirname, "..")

describe("Effect lint policy", () => {
  // admits: boundary-io: a renamed plugin entry, or an upgrade that stops reading the policy, makes the
  // real binary exit 0 with nothing checked; only a planted leak shows the lint is running.
  it("fails on an exported unstable Effect type and on a run inside an Effect", () => {
    const lint = spawnSync(
      path.join(REPO_ROOT, "node_modules/.bin/effect-tsgo"),
      ["tsc", "--noEmit", "--pretty", "false", "-p", "test/fixtures/effect-lint/tsconfig.json"],
      { cwd: REPO_ROOT, encoding: "utf8" }
    )
    expect(lint.status).not.toBe(0)
    expect(lint.stdout).toMatch(/error TS\d+: .*LeaksUnstable` exposes `Call`.*effect\(apiStabilityLeak\)/)
    expect(lint.stdout).toMatch(/error TS\d+: .*effect\(runEffectInsideEffect\)/)
  }, 30_000)

  // admits: algorithmic: each refusal is its own branch, and a branch that stops firing leaves the lint green.
  it("refuses a policy that misses, invents, softens or keeps a deprecated rule, or is not read at all", () => {
    const catalog = {
      definitions: {
        effectLanguageServicePluginDiagnosticSeverityDefinition: {
          properties: { a: {}, b: {}, old: { description: "Deprecated: use a instead." } },
        },
      },
    }
    const policy = (diagnosticSeverity: Record<string, string>, name = "@effect/language-service") => ({
      compilerOptions: { plugins: [{ name, diagnosticSeverity }] },
    })
    expect(effectPolicyProblems(policy({ a: "error", b: "off" }), catalog)).toEqual([])
    expect(effectPolicyProblems(policy({ a: "error" }), catalog)).toEqual(["b: shipped but not configured"])
    expect(effectPolicyProblems(policy({ a: "error", b: "suggestion", c: "off", old: "off" }), catalog)).toEqual([
      'b: "suggestion" is not error, warning or off',
      "c: configured but not shipped",
      "old: deprecated, remove it",
    ])
    expect(effectPolicyProblems(policy({ a: "error", b: "off" }, "effect"), catalog)).toHaveLength(1)
    expect(effectPolicyProblems(policy({ a: "error", b: "off" }), {})).toHaveLength(1)
  })
})
