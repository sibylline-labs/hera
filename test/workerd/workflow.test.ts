import { spawnSync } from "node:child_process"
import { mkdirSync } from "node:fs"
import { join } from "node:path"
import { Miniflare } from "miniflare"
import { afterAll, beforeAll, expect, test } from "vitest"

/** `Hera.workflow` on workerd, where the real engine decides on attempts, replays and rollbacks. */
const repoRoot = join(import.meta.dirname, "..", "..")
const outDir = join(repoRoot, "data", "scratch", "workerd-workflow")
const POLL_DEADLINE_MS = 10_000

let mf: Miniflare | undefined

beforeAll(async () => {
  mkdirSync(outDir, { recursive: true })
  const build = spawnSync(
    "bun",
    [
      "build",
      join(import.meta.dirname, "fixture", "workflow-worker.ts"),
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
  mf = new Miniflare({
    modules: true,
    scriptPath: join(outDir, "workflow-worker.js"),
    compatibilityDate: "2026-07-01",
    workflows: { FLOW: { name: "fixture-flow", className: "Flow" } },
  })
  await mf.ready
}, 30_000)

afterAll(async () => {
  await mf?.dispose()
})

interface Observed {
  readonly status: string
  readonly output?: unknown
  readonly error?: string
  readonly ran: ReadonlyArray<string>
}

async function call(op: string, id: string, query = "", body?: unknown): Promise<Observed> {
  const response = await mf!.dispatchFetch(`http://flow/${op}?id=${id}${query}`, {
    method: "POST",
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  })
  const text = await response.text()
  expect(response.status, text).toBe(200)
  return JSON.parse(text) as Observed
}

async function until(id: string, done: (seen: Observed) => boolean): Promise<Observed> {
  const deadline = Date.now() + POLL_DEADLINE_MS
  let last = await call("status", id)
  while (!done(last) && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 50))
    last = await call("status", id)
  }
  expect(done(last), JSON.stringify(last)).toBe(true)
  return last
}

const settled = ({ status }: Observed) => status === "complete" || status === "errored"
const start = (scenario: string, filler = 0) => call("create", scenario, `&scenario=${scenario}&filler=${filler}`)

// admits: boundary-io: a replay that ran a finished body again, or a `run` whose handler swallowed the
// engine's pause; only the real engine replays and pauses
test("a replay answers a finished step from storage, and a pause passes every handler", async () => {
  await start("replay")
  await until("replay", ({ ran }) => ran.includes("draw"))
  await call("pause", "replay")
  expect((await until("replay", ({ status }) => status === "paused")).ran).toEqual(["run", "draw"])
  await call("resume", "replay")
  await call("send", "replay", "", { n: 7 })
  const { output, ran, status } = await until("replay", settled)
  expect({ status, ran }).toEqual({ status: "complete", ran: ["run", "draw", "run"] })
  expect(output).toEqual({ drawn: expect.any(Number), n: 7 })
}, 25_000)

// admits: boundary-io: the engine retries an error it does not recognise as final, and an RPC hop drops
// the error's class, so neither the attempt count nor the code can be seen without it
test("a permanent failure makes one attempt, a transient one retries, and `run` reads each code", async () => {
  await start("failures")
  const { output, ran } = await until("failures", settled)
  expect(output).toEqual(["forbidden", "bad_gateway", "bad_gateway"])
  expect(ran).toEqual(["run", "refusal 1", "marked 1", "transient 1", "transient 2"])
}, 15_000)

// admits: boundary-io: the engine calls a rollback after `run` has ended, over RPC
test("a permanent failure undoes the started steps, newest first, and names its code on the instance", async () => {
  await start("rollback")
  const { error, ran, status } = await until("rollback", settled)
  expect(status).toBe("errored")
  expect(error).toMatch(/^\[forbidden\] /)
  expect(ran).toEqual(["run", "charge 1", "undo charge undefined", "undo reserve r1 forbidden"])
}, 15_000)

// admits: boundary-io: the engine stores what a step throws and answers it from `status()`
test("a defect's own text never reaches the instance's stored error", async () => {
  await start("defect")
  const { error, status } = await until("defect", settled)
  expect(status).toBe("errored")
  expect(error).toMatch(/^\[workflow_defect\] /)
  expect(error).not.toContain("hunter2")
}, 15_000)

// admits: boundary-io: the local engine takes every one of these, so only Hera's own guard fails here
test("a local run refuses what production refuses", async () => {
  await start("guards")
  await call("send", "guards", "", "y".repeat(1_048_577))
  const { output, ran } = await until("guards", settled)
  expect(output).toEqual([
    "payload_too_large",
    "workflow_result_unserializable",
    "workflow_event_type_invalid",
    "payload_too_large",
    "workflow_timeout",
  ])
  expect(ran).toEqual(["run", "big 1"])

  await call("create", "trigger", `&scenario=none&filler=${1_048_577}`)
  const trigger = await until("trigger", settled)
  expect(trigger).toMatchObject({ status: "errored", ran: [] })
  expect(trigger.error).toMatch(/^\[payload_too_large\] /)
}, 25_000)
