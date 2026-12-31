import { spawnSync } from "node:child_process"
import fs from "node:fs"
import path from "node:path"
import { pathToFileURL } from "node:url"
import * as Effect from "effect/Effect"
import { afterAll, beforeAll, describe, expect, test, vi } from "vitest"
import { defaultRunner, isPidAlive } from "../src/cli/index.js"

const REPO = path.resolve(import.meta.dirname, "..")
const PROCESS_MODULE = pathToFileURL(path.join(REPO, "src/cli/process/index.ts")).href

let dir: string

beforeAll(() => {
  fs.mkdirSync(path.join(REPO, "data/scratch"), { recursive: true })
  dir = fs.mkdtempSync(path.join(REPO, "data/scratch/process-foreground-"))
})
afterAll(() => {
  fs.rmSync(dir, { recursive: true, force: true })
})

/** Writes a CLI that has `defaultRunner`, `Effect`, `Fiber`, `existsSync` and `ChildProcess` in scope, and answers its path. */
function writeCli(name: string, body: string): string {
  const file = path.join(dir, `${name}.mjs`)
  fs.writeFileSync(
    file,
    `import { ChildProcess } from "node:child_process"
import { existsSync } from "node:fs"
import * as Effect from "effect/Effect"
import * as Fiber from "effect/Fiber"
import { defaultRunner } from ${JSON.stringify(PROCESS_MODULE)}
${body}
`
  )
  return file
}

describe("Runner.run and a child that a signal ends", () => {
  // admits: boundary-io: how a child ended is the kernel's wait status, read through the runtime.
  test.each([
    { signal: "SIGKILL", exitCode: 137 },
    { signal: "SIGTERM", exitCode: 143 }
  ])("$signal answers $exitCode and its name", async ({ signal, exitCode }) => {
    const ran = await defaultRunner.runPromise({ cmd: "sh", args: ["-c", `echo out; kill -s ${signal.slice(3)} $$`] })
    expect(ran).toMatchObject({ exitCode, signal, stdout: "out\n", timedOut: false })
  })

  // admits: boundary-io: the deadline's own SIGTERM ends the child, and must not read as a signal death.
  test("a timeout stays 124, with no signal", async () => {
    const ran = await defaultRunner.runPromise({ cmd: "sleep", args: ["30"], timeoutMs: 100 })
    expect(ran).toMatchObject({ exitCode: 124, timedOut: true })
    expect(ran.signal).toBeUndefined()
  })
})

describe("Runner.runInteractive in the foreground of a pipeline", () => {
  // admits: boundary-io: which process holds the CLI's stdin and stdout is kernel state.
  test.each([{ ownGroup: false }, { ownGroup: true }])("the child reads the CLI's stdin (ownGroup: $ownGroup)", ({ ownGroup }) => {
    const file = writeCli(
      `stdin-${ownGroup}`,
      `
const spec = { cmd: "sh", args: ["-c", "cat; kill -9 $$"], ownGroup: ${ownGroup} }
console.log(JSON.stringify(await Effect.runPromise(defaultRunner.runInteractive(spec))))`
    )
    const run = spawnSync("bun", [file], { encoding: "utf8", input: "hello\n", timeout: 20_000 })
    expect(run.stdout).toBe(`hello\n${JSON.stringify({ exitCode: 137, signal: "SIGKILL" })}\n`)
  }, 30_000)
})

describe("Runner.runInteractive onStart", () => {
  // admits: boundary-io: the pid is the kernel's process id; it must name the live child before the child ends.
  test.each([{ ownGroup: false }, { ownGroup: true }])("answers the live child's pid before it ends (ownGroup: $ownGroup)", ({ ownGroup }) => {
    const file = writeCli(
      `on-start-${ownGroup}`,
      `
const seen = []
const spec = {
  cmd: "sh", args: ["-c", "echo $$; sleep 0.3"], ownGroup: ${ownGroup},
  onStart: (pid) => { seen.push({ pid, alive: (() => { try { process.kill(pid, 0); return true } catch { return false } })() }) }
}
await Effect.runPromise(defaultRunner.runInteractive(spec))
console.log(JSON.stringify(seen))`
    )
    const run = spawnSync("bun", [file], { encoding: "utf8", timeout: 20_000 })
    const [childPid, seen] = run.stdout.trim().split("\n")
    expect(JSON.parse(seen ?? "[]")).toEqual([{ pid: Number(childPid), alive: true }])
  }, 30_000)
})

describe("Runner.runInteractive with ownGroup", () => {
  // admits: boundary-io: group membership outlives the parent link only in the kernel's process table.
  // The descendant's parent exits at once, so no walk from the child finds it.
  test("interrupting it ends a descendant whose parent has exited", async () => {
    const pidFile = path.join(dir, "reparented.pid")
    const orphan = `(sh -c 'echo $$ > "$0.tmp"; mv "$0.tmp" "$0"; exec sleep 60' "${pidFile}" >/dev/null 2>&1 &)`
    const file = writeCli(
      "reparented",
      `
const spec = { cmd: "sh", args: ["-c", ${JSON.stringify(`${orphan}; exec sleep 60`)}], ownGroup: true, killGraceMs: 300 }
const fiber = Effect.runFork(defaultRunner.runInteractive(spec))
while (!existsSync(${JSON.stringify(pidFile)})) await new Promise((r) => setTimeout(r, 10))
await Effect.runPromise(Fiber.interrupt(fiber))
console.log("INTERRUPTED")`
    )
    const run = spawnSync("bun", [file], { encoding: "utf8", timeout: 20_000 })
    const pid = Number(fs.readFileSync(pidFile, "utf8"))
    try {
      expect(run.stdout).toBe("INTERRUPTED\n")
      await vi.waitFor(() => expect(isPidAlive(pid)).toBe(false), { timeout: 5_000 })
    } finally {
      if (isPidAlive(pid)) process.kill(pid, "SIGKILL")
    }
  }, 30_000)

  // admits: boundary-io: delivery order against the child's exit is process state. The CLI signals itself one
  // event-loop turn after the child's "close"; a child in the CLI's own group would have taken that Ctrl-C.
  test("a Ctrl-C after the child ended is the CLI's", () => {
    const file = writeCli(
      "late",
      `
const emit = ChildProcess.prototype.emit
ChildProcess.prototype.emit = function (event, ...args) {
  if (event === "close") setImmediate(() => process.kill(process.pid, "SIGINT"))
  return emit.call(this, event, ...args)
}
await Effect.runPromise(defaultRunner.runInteractive({ cmd: "true", ownGroup: true }))
await new Promise((r) => setTimeout(r, 300))
console.log("WENT-ON")`
    )
    const run = spawnSync("bun", [file], { encoding: "utf8", timeout: 20_000 })
    expect({ out: run.stdout, signal: run.signal }).toEqual({ out: "", signal: "SIGINT" })
  }, 30_000)
})
