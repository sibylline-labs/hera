import { spawnSync } from "node:child_process"
import fs from "node:fs"
import path from "node:path"
import { pathToFileURL } from "node:url"
import * as Effect from "effect/Effect"
import { afterAll, beforeAll, describe, expect, test, vi } from "vitest"
import { ErisError, Runner, isPidAlive } from "../src/cli/index.js"
import { HeraTest } from "../src/testing/index.js"
import { noCore } from "./fixtures/no-core.js"

const REPO = path.resolve(import.meta.dirname, "..")
const PROCESS_MODULE = pathToFileURL(path.join(REPO, "src/cli/process/index.ts")).href
const PTY = path.join(REPO, "test/fixtures/pty.mjs")
const FOREVER = "setInterval(() => {}, 1000)"

let dir: string

beforeAll(() => {
  fs.mkdirSync(path.join(REPO, "data/scratch"), { recursive: true })
  dir = fs.mkdtempSync(path.join(REPO, "data/scratch/process-modes-"))
})
afterAll(() => {
  fs.rmSync(dir, { recursive: true, force: true })
})

/** Writes a CLI that has `defaultRunner`, `Effect`, `Fiber`, `existsSync`, `spawnSync` and `ChildProcess` in scope, and answers its path. */
function writeCli(name: string, body: string): string {
  const file = path.join(dir, `${name}.mjs`)
  fs.writeFileSync(
    file,
    `import { ChildProcess, spawnSync } from "node:child_process"
import { existsSync } from "node:fs"
import * as Effect from "effect/Effect"
import * as Fiber from "effect/Fiber"
import { defaultRunner } from ${JSON.stringify(PROCESS_MODULE)}
${body}
`
  )
  return file
}

describe("Runner.spawnDetached", () => {
  // admits: boundary-io: which process holds a pipe, and what outlives its parent, is kernel state.
  // The child never ends by itself, so a CLI that waited on it, or left it a pipe, runs into the timeout.
  test("the child outlives its CLI and holds none of its pipes", async () => {
    const cli = writeCli(
      "detached",
      `
const forever = { cmd: process.execPath, args: ["-e", ${JSON.stringify(FOREVER)}] }
let supervised
const ready = new Promise((resolve) => {
  void defaultRunner.runPromise({
    cmd: process.execPath,
    args: ["-e", "console.log(process.pid);" + ${JSON.stringify(FOREVER)}],
    streamStdout: (chunk) => { supervised = Number(chunk); resolve() },
  })
})
await ready
const { pid } = await Effect.runPromise(defaultRunner.spawnDetached(forever))
console.log(JSON.stringify({ pid, supervised }))
process.exit(0)`
    )
    const run = spawnSync("bun", [cli], { encoding: "utf8", timeout: 20_000 })
    expect(run.error).toBeUndefined()
    const { pid, supervised } = JSON.parse(run.stdout) as { pid: number; supervised: number }
    try {
      // The CLI's teardown ran: it ended the supervised child, and left the detached one alone.
      await vi.waitFor(() => expect(isPidAlive(supervised)).toBe(false), { timeout: 10_000 })
      expect(isPidAlive(pid)).toBe(true)
      const group = spawnSync("ps", ["-o", "pgid=", "-p", String(pid)], { encoding: "utf8" })
      expect(Number(group.stdout)).toBe(pid)
    } finally {
      process.kill(pid, "SIGKILL")
    }
  }, 30_000)

  // admits: boundary-io: the failure arrives as an event after spawn() returned; unheard, it ends the process.
  test("a command that cannot start fails the Effect in either mode", async () => {
    const spec = { cmd: "hera-no-such-command", args: ["--password", "raw-argument"] }
    for (const start of [Effect.asVoid(Runner.spawnDetached(spec)), Effect.asVoid(Runner.runInteractive(spec))]) {
      const error = await Effect.runPromise(Effect.flip(start).pipe(Effect.provide(Runner.live)))
      expect(ErisError.is(error) && error.slug).toBe("runner-spawn-failed")
      expect(error.what).toContain("hera-no-such-command")
      expect(JSON.stringify(error)).not.toContain("raw-argument")
    }
  })
})

describe("Runner.runInteractive on a terminal", () => {
  const READY = "echo READY $PPID $$"
  // SIGHUP is ignored so that the end of the terminal's session never does the CLI's work for it.
  const RAW = `trap '' HUP; stty raw -echo; ${READY};`
  // The CLI looks at the terminal while it is still running: its runtime resets the modes at exit.
  const look = `
spawnSync("sh", ["-c", 'echo; echo "MODES $(stty -a | tr "\\\\n" " ")"; echo "GROUPS $(ps -o pgid=,tpgid= -p $PPID)"'], { stdio: "inherit" })`
  const report = `
const result = await Effect.runPromise(defaultRunner.runInteractive(spec))
console.log("RESULT " + JSON.stringify(result))${look}`

  /** Runs a CLI file on a terminal, inside a shell that prints what the CLI left behind. */
  const onTerminal = (file: string, env: Readonly<Record<string, string>>): string => {
    const shell = `trap : INT; bun "$1"; echo "EXIT $?"; echo "MODES $(stty -a | tr '\\n' ' ')"; echo "GROUPS $(ps -o pgid=,tpgid= -p $$)"; echo PTY-END`
    const run = spawnSync("bun", [PTY, "sh", "-c", shell, "sh", file], {
      encoding: "utf8",
      timeout: 25_000,
      env: { ...process.env, BUN_CONFIG_VERBOSE_FETCH: "1", ...env }
    })
    return run.stdout
  }

  /**
   * Each case leaves the child in charge of the terminal, then ends it another way. The CLI, or the
   * shell around it when the CLI is gone, prints the terminal's modes and its foreground group.
   */
  const cases: ReadonlyArray<{
    readonly name: string
    readonly child: readonly [cmd: string, ...args: string[]]
    readonly ownGroup?: true
    readonly cli?: string
    readonly action?: string
    readonly result?: unknown
    readonly out?: string
    readonly exit: number
  }> = [
    {
      name: "the child exits, having seen no BUN_CONFIG_VERBOSE_FETCH",
      child: ["sh", "-c", `${RAW} exit "\${BUN_CONFIG_VERBOSE_FETCH:-7}"`],
      result: { exitCode: 7 },
      exit: 0
    },
    {
      name: "the child is killed",
      child: ["sh", "-c", `${RAW} kill -9 $$`],
      result: { exitCode: 137, signal: "SIGKILL" },
      exit: 0
    },
    {
      name: "a job-control shell is killed holding the foreground",
      child: ["bash", "--norc", "-ic", `${READY}; kill -9 $$`],
      result: { exitCode: 137, signal: "SIGKILL" },
      exit: 0
    },
    {
      name: "Ctrl-C, which only the child answers",
      child: ["sh", "-c", `trap 'stty raw -echo; exit 5' INT; ${READY}; while :; do sleep 0.1; done`],
      action: "ctrl-c",
      result: { exitCode: 5 },
      exit: 0
    },
    {
      name: "a child in its own group reads what is typed",
      child: ["sh", "-c", `${READY}; stty -echo; read line; stty raw; [ "$line" = typed ] && exit 7`],
      ownGroup: true,
      action: "type",
      result: { exitCode: 7 },
      exit: 0
    },
    {
      name: "Ctrl-C, passed on once to a child in its own group",
      child: ["sh", "-c", `n=0; trap 'n=$((n+1))' INT; stty -echo; ${READY}; while [ $n = 0 ]; do sleep 0.1; done; sleep 0.5; exit $((n+4))`],
      ownGroup: true,
      action: "ctrl-c",
      result: { exitCode: 5 },
      exit: 0
    },
    {
      name: "SIGTERM to the CLI of a child in its own group",
      child: ["sh", "-c", `${RAW} exec sleep 60`],
      ownGroup: true,
      action: "SIGTERM",
      exit: 143
    },
    { name: "SIGTERM to the CLI", child: ["sh", "-c", `${RAW} exec sleep 60`], action: "SIGTERM", exit: 143 },
    { name: "SIGHUP to the CLI", child: ["sh", "-c", `${RAW} exec sleep 60`], action: "SIGHUP", exit: 129 },
    {
      name: "SIGTERM to the CLI, which the child ignores",
      child: ["sh", "-c", `trap '' TERM; ${RAW} exec sleep 60`],
      action: "SIGTERM",
      exit: 143
    },
    {
      name: "the fiber is interrupted",
      child: ["sh", "-c", `${RAW} : > "$MARK"; exec sleep 60`],
      cli: `
const fiber = Effect.runFork(defaultRunner.runInteractive(spec))
while (!existsSync(process.env.MARK)) await new Promise((r) => setTimeout(r, 10))
await Effect.runPromise(Fiber.interrupt(fiber))${look}`,
      exit: 0
    },
    {
      name: "onStart throws",
      child: ["sh", "-c", `${RAW} exec sleep 60`],
      cli: `
// The callback waits so that the child has taken the terminal before it throws.
spec.onStart = () => {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 700)
  throw new Error("secret-detail")
}
const failed = await Effect.runPromise(Effect.flip(defaultRunner.runInteractive(spec)))
console.log("FAILED " + failed.slug + " " + JSON.stringify(failed).includes("secret-detail"))${look}`,
      out: "FAILED runner-spawn-failed false",
      exit: 0
    },
    {
      name: "onStart throws, in its own group",
      child: ["sh", "-c", `${RAW} exec sleep 60`],
      ownGroup: true,
      cli: `
// The callback waits so that the child has taken the terminal before it throws.
spec.onStart = () => {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 700)
  throw new Error("secret-detail")
}
const failed = await Effect.runPromise(Effect.flip(defaultRunner.runInteractive(spec)))
console.log("FAILED " + failed.slug + " " + JSON.stringify(failed).includes("secret-detail"))${look}`,
      out: "FAILED runner-spawn-failed false",
      exit: 0
    },
    {
      name: "the CLI calls process.exit",
      child: ["sh", "-c", `${RAW} : > "$MARK"; exec sleep 60`],
      cli: `
Effect.runFork(defaultRunner.runInteractive(spec))
while (!existsSync(process.env.MARK)) await new Promise((r) => setTimeout(r, 10))
process.exit(9)`,
      exit: 9
    }
  ]

  // admits: boundary-io: terminal modes, the foreground group and signal delivery are kernel state.
  test.each(cases)("the terminal comes back: $name", async ({ name, child, ownGroup, cli, action, result, out: expectedOut, exit }) => {
    const slug = name.replace(/\W+/g, "-")
    const [cmd, ...args] = child
    const file = writeCli(
      slug,
      `const spec = ${JSON.stringify({ cmd, args, ownGroup, killGraceMs: 300 })}
${cli ?? report}`
    )
    const out = onTerminal(file, { PTY_ACTION: action ?? "", MARK: path.join(dir, `${slug}.mark`) })
    expect(out).toContain(`EXIT ${exit}`)
    if (expectedOut !== undefined) expect(out).toContain(expectedOut)
    const reported = /RESULT (\{.*?\})/.exec(out)?.[1]
    expect(reported === undefined ? undefined : JSON.parse(reported)).toEqual(result)
    const modes = [...out.matchAll(/MODES (.*)/g)]
    const groups = [...out.matchAll(/GROUPS\s+(\d+)\s+(\d+)/g)]
    expect(modes.length).toBe(exit === 0 ? 2 : 1)
    for (const [, line] of modes) expect(line?.split(/[\s;]+/)).toEqual(expect.arrayContaining(["icanon", "echo", "isig"]))
    expect(groups.length).toBe(modes.length)
    for (const [, own, foreground] of groups) expect(foreground).toBe(own)
    const pid = Number(/READY \d+ (\d+)/.exec(out)?.[1])
    expect(pid).toBeGreaterThan(0)
    await vi.waitFor(() => expect(isPidAlive(pid)).toBe(false), { timeout: 5_000 })
  }, 30_000)

  // admits: boundary-io: signal listeners of both modes meet on one process; the supervised child must not be orphaned.
  test.each([
    { when: "during the interactive child", action: "SIGTERM", child: `${RAW} exec sleep 60` },
    { when: "after a Ctrl-C the interactive child took", action: "ctrl-c", child: `${READY}; exec sleep 60` }
  ])("SIGTERM $when still ends a supervised child", async ({ action, child }) => {
    const pidFile = path.join(dir, `supervised-${action}.pid`)
    const recordPid = `require("node:fs").writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); ${FOREVER}`
    const file = writeCli(
      `supervised-${action}`,
      `
void defaultRunner.runPromise({ cmd: process.execPath, args: ["-e", ${JSON.stringify(recordPid)}] })
while (!existsSync(${JSON.stringify(pidFile)})) await new Promise((r) => setTimeout(r, 10))
await Effect.runPromise(defaultRunner.runInteractive({ cmd: "sh", args: ["-c", ${JSON.stringify(child)}] }))
process.kill(process.pid, "SIGTERM")`
    )
    expect(onTerminal(file, { PTY_ACTION: action })).toContain("EXIT 143")
    const pid = Number(fs.readFileSync(pidFile, "utf8"))
    try {
      await vi.waitFor(() => expect(isPidAlive(pid)).toBe(false), { timeout: 5_000 })
    } finally {
      if (isPidAlive(pid)) process.kill(pid, "SIGKILL")
    }
  }, 40_000)
})

describe("Runner.runInteractive and a signal handled after the child's exit", () => {
  // A terminal signals the CLI and its child together, and the CLI may handle the child's exit first.
  // The CLI forces that order: it signals itself one event-loop turn after the child's "close".
  const script = (signal: NodeJS.Signals, pidFile: string | undefined): string => `
const supervised = ${JSON.stringify(pidFile ?? null)}
if (supervised !== null) {
  void defaultRunner.runPromise({ cmd: process.execPath, args: ["-e", ${JSON.stringify(
    `require("node:fs").writeFileSync(process.argv[1], String(process.pid)); ${FOREVER}`
  )}, supervised] })
  while (!existsSync(supervised)) await new Promise((r) => setTimeout(r, 10))
}
let sent
const signalled = new Promise((resolve) => { sent = resolve })
const emit = ChildProcess.prototype.emit
ChildProcess.prototype.emit = function (event, ...args) {
  if (event === "close") setImmediate(() => { process.kill(process.pid, "${signal}"); sent() })
  return emit.call(this, event, ...args)
}
await Effect.runPromise(defaultRunner.runInteractive({ cmd: "sh", args: ["-c", "exit 0"] }))
// Only a CLI that is still alive a turn after the signal gets this far.
await signalled
await new Promise((r) => setImmediate(r))
console.log("WENT-ON")
process.kill(process.pid, "${signal}")
setInterval(() => {}, 1000)`

  // admits: boundary-io: signal disposition and delivery order against a child's exit are process state.
  test.each(
    (["SIGINT", "SIGQUIT"] as const).flatMap((signal) =>
      [false, true].map((supervise) => ({ signal, supervise, mode: supervise ? "with" : "without" }))
    )
  )("$signal is the child's, $mode a supervised child; the next one ends the CLI", async ({ signal, supervise }) => {
    const slug = `late-${signal}-${supervise}`
    const pidFile = supervise ? path.join(dir, `${slug}.pid`) : undefined
    const file = writeCli(slug, script(signal, pidFile))
    const run = spawnSync(...noCore("bun", [file]), { encoding: "utf8", timeout: 20_000 })
    const pid = pidFile === undefined ? undefined : Number(fs.readFileSync(pidFile, "utf8"))
    try {
      expect({ out: run.stdout, signal: run.signal }).toEqual({ out: "WENT-ON\n", signal })
      if (pid !== undefined) await vi.waitFor(() => expect(isPidAlive(pid)).toBe(false), { timeout: 5_000 })
    } finally {
      if (pid !== undefined && isPidAlive(pid)) process.kill(pid, "SIGKILL")
    }
  }, 30_000)
})

describe("a signal the CLI's own listener handles", () => {
  // admits: boundary-io: signal listeners and delivery are process state; a child left unforwarded outlives its CLI.
  test.each([
    { handled: "SIGINT", fatal: "SIGTERM" },
    { handled: "SIGQUIT", fatal: "SIGHUP" },
    { handled: "SIGHUP", fatal: "SIGQUIT" },
    { handled: "SIGTERM", fatal: "SIGINT" }
  ] as const)("$handled leaves $fatal forwarded to the supervised child", async ({ handled, fatal }) => {
    const pidFile = path.join(dir, `handled-${handled}.pid`)
    const recordPid = `require("node:fs").writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); ${FOREVER}`
    const file = writeCli(
      `handled-${handled}`,
      `
void defaultRunner.runPromise({ cmd: process.execPath, args: ["-e", ${JSON.stringify(recordPid)}] })
while (!existsSync(${JSON.stringify(pidFile)})) await new Promise((r) => setTimeout(r, 10))
await new Promise((resolve) => {
  process.once("${handled}", () => setImmediate(resolve))
  process.kill(process.pid, "${handled}")
})
console.log("WENT-ON")
process.kill(process.pid, "${fatal}")
setInterval(() => {}, 1000)`
    )
    const run = spawnSync(...noCore("bun", [file]), { encoding: "utf8", timeout: 20_000 })
    const pid = Number(fs.readFileSync(pidFile, "utf8"))
    try {
      expect({ out: run.stdout, signal: run.signal }).toEqual({ out: "WENT-ON\n", signal: fatal })
      await vi.waitFor(() => expect(isPidAlive(pid)).toBe(false), { timeout: 5_000 })
    } finally {
      if (isPidAlive(pid)) process.kill(pid, "SIGKILL")
    }
  }, 30_000)

  // admits: boundary-io: the forwarding and interactive listeners meet on one process; each must not count the other as the CLI's own.
  test("SIGTERM during an interactive child beside a supervised one ends the CLI", async () => {
    const pidFile = path.join(dir, "beside.pid")
    const mark = path.join(dir, "beside.mark")
    const recordPid = `require("node:fs").writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); ${FOREVER}`
    const file = writeCli(
      "beside",
      `
void defaultRunner.runPromise({ cmd: process.execPath, args: ["-e", ${JSON.stringify(recordPid)}] })
while (!existsSync(${JSON.stringify(pidFile)})) await new Promise((r) => setTimeout(r, 10))
void Effect.runPromise(defaultRunner.runInteractive({ cmd: "sh", args: ["-c", ${JSON.stringify(`: > "${mark}"; exec sleep 60`)}] }))
  .then(() => console.log("WENT-ON"))
while (!existsSync(${JSON.stringify(mark)})) await new Promise((r) => setTimeout(r, 10))
process.kill(process.pid, "SIGTERM")
setInterval(() => {}, 1000)`
    )
    const run = spawnSync("bun", [file], { encoding: "utf8", timeout: 20_000 })
    const pid = Number(fs.readFileSync(pidFile, "utf8"))
    try {
      expect({ out: run.stdout, signal: run.signal }).toEqual({ out: "", signal: "SIGTERM" })
      await vi.waitFor(() => expect(isPidAlive(pid)).toBe(false), { timeout: 5_000 })
    } finally {
      if (isPidAlive(pid)) process.kill(pid, "SIGKILL")
    }
  }, 30_000)
})

describe("a signal that arrives while the child starts", () => {
  // admits: boundary-io: signal delivery against listener installation is process state.
  // Registering a listener for the signal stalls, and the child signals its CLI as soon as it runs, so
  // a listener installed after the spawn is always too late.
  test.each([
    { mode: "runInteractive", signal: "SIGTERM", ends: "exec sleep 60 >/dev/null 2>&1", expected: { out: "", signal: "SIGTERM" } },
    { mode: "runInteractive", signal: "SIGINT", ends: "exit 5", expected: { out: "EXIT 5\n", signal: null } },
    { mode: "runPromise", signal: "SIGTERM", ends: "exec sleep 60 >/dev/null 2>&1", expected: { out: "", signal: "SIGTERM" } }
  ] as const)("$mode handles $signal and leaves no child", async ({ mode, signal, ends, expected }) => {
    const pidFile = path.join(dir, `starting-${mode}-${signal}.pid`)
    const child = `echo $$ > "${pidFile}"; kill -s ${signal.slice(3)} $PPID; ${ends}`
    const call = mode === "runPromise" ? "defaultRunner.runPromise(spec)" : "Effect.runPromise(defaultRunner.runInteractive(spec))"
    const file = writeCli(
      `starting-${mode}-${signal}`,
      `
const on = process.on.bind(process)
process.on = (event, listener) => {
  if (event === "${signal}") Bun.sleepSync(500)
  return on(event, listener)
}
const spec = ${JSON.stringify({ cmd: "sh", args: ["-c", child], killGraceMs: 300 })}
console.log("EXIT " + (await ${call}).exitCode)`
    )
    const run = spawnSync("bun", [file], { encoding: "utf8", timeout: 20_000 })
    const pid = Number(fs.readFileSync(pidFile, "utf8"))
    try {
      expect({ out: run.stdout, signal: run.signal }).toEqual(expected)
      await vi.waitFor(() => expect(isPidAlive(pid)).toBe(false), { timeout: 5_000 })
    } finally {
      if (isPidAlive(pid)) process.kill(pid, "SIGKILL")
    }
  }, 30_000)
})

describe("HeraTest.runner", () => {
  // admits: integration: the fake behind the Runner service, as a verb under test reads it.
  test("records each mode and answers from its script", async () => {
    const refused = ErisError.operational("runner-spawn-failed", { what: "no gcloud" })
    const fake = HeraTest.runner({
      run: (spec) => Effect.succeed({ stdout: `ran ${spec.cmd}` }),
      runInteractive: () => Effect.fail(refused)
    })
    const program = Effect.gen(function* () {
      const ran = yield* Runner.run({ cmd: "git" })
      yield* Runner.spawnDetached({ cmd: "eris", args: ["warm"] })
      const failed = yield* Effect.flip(Runner.runInteractive({ cmd: "gcloud" }))
      return { ran, failed }
    })
    const { ran, failed } = await Effect.runPromise(Effect.provide(program, Runner.layer(fake.runner)))
    expect(ran).toEqual({ exitCode: 0, stdout: "ran git", stderr: "", timedOut: false })
    expect(failed).toBe(refused)
    expect(fake.runs).toEqual([{ cmd: "git" }])
    expect(fake.detached).toEqual([{ cmd: "eris", args: ["warm"] }])
    expect(fake.interactive).toEqual([{ cmd: "gcloud" }])
  })

  // admits: integration: a verb under test must see the same onStart contract as the live runner.
  test("calls onStart with a pid, and fails like the live runner when it throws", async () => {
    const fake = HeraTest.runner()
    const pids: number[] = []
    const ok = Runner.runInteractive({ cmd: "make", onStart: (pid) => void pids.push(pid) })
    await Effect.runPromise(Effect.provide(ok, Runner.layer(fake.runner)))
    expect(pids).toEqual([4_242])
    const bad = Runner.runInteractive({ cmd: "make", onStart: () => { throw new Error("secret-detail") } })
    const failed = await Effect.runPromise(Effect.flip(Effect.provide(bad, Runner.layer(fake.runner))))
    expect(ErisError.is(failed) && failed.slug).toBe("runner-spawn-failed")
    expect(JSON.stringify(failed)).not.toContain("secret-detail")
  })
})
