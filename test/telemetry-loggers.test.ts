import { inspect } from "node:util"
import * as Cause from "effect/Cause"
import * as Console from "effect/Console"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Logger from "effect/Logger"
import { describe, expect, test } from "vitest"
import { forkInvocation, HeraTelemetry } from "../src/core/telemetry/index.js"
import { makeTelemetryHarness } from "./telemetry-helpers.js"

type AnyLogger = Logger.Logger<unknown, unknown>
type Harness = ReturnType<typeof makeTelemetryHarness>

/** A consumer's own logger: it keeps what it was handed and writes nowhere. */
function listener() {
  const heard: string[] = []
  const logger = Logger.make<unknown, void>(({ message }) => void heard.push(String(Array.isArray(message) ? message[0] : message)))
  return { heard, logger }
}

/** Every write to Effect's `Console`, whatever the method. */
function recordingConsole() {
  const lines: string[] = []
  const console = new Proxy({} as Console.Console, {
    get: () => (...args: ReadonlyArray<unknown>) => void lines.push(args.map(String).join(" ")),
  })
  return { lines, console }
}

/** Runs `effect` as one invocation whose caller installed `loggers`, and waits for its exports. */
async function underLoggers<A>(
  h: Harness,
  loggers: ReadonlyArray<AnyLogger>,
  effect: Effect.Effect<A>,
  options?: { readonly mergeWithExisting: boolean }
): Promise<ReadonlyArray<string>> {
  const { lines, console } = recordingConsole()
  await Effect.runPromise(
    HeraTelemetry.run(h.telemetry, { name: "x", source: "external", waitUntil: h.waitUntil }, effect).pipe(
      Effect.provide(Logger.layer(loggers, options)),
      Effect.provide(Layer.succeed(Console.Console, console))
    )
  )
  await h.settle()
  return lines
}

describe("a caller's Effect loggers inside an invocation", () => {
  // admits: integration: effect's own log dispatch reads the logger set from the fiber; the line must reach the consumer once, export once, and miss both of effect's defaults
  test("hear each line once, while Effect's defaults stay out", async () => {
    const h = makeTelemetryHarness()
    const { heard, logger } = listener()
    const failed = Effect.logError("line", Cause.fail(new Error("raw upstream words"))).pipe(Effect.withSpan("s"))
    const lines = await underLoggers(h, [logger], failed, { mergeWithExisting: true })
    expect(heard).toEqual(["line"])
    expect(lines).toEqual([])
    expect(h.logs().map((log) => log.body)).toEqual(["line"])
    expect(h.spans().map((span) => [span.name, span.events])).toEqual([["s", []]])
    expect(JSON.stringify(h.posts)).not.toContain("raw upstream words")
  })

  // admits: integration: rests on where effect's console loggers look up `Console`, which no type states
  test.each([
    ["consoleJson", Logger.consoleJson],
    ["consoleLogFmt", Logger.consoleLogFmt],
    ["consoleStructured", Logger.consoleStructured],
    ["consolePretty", Logger.consolePretty()],
    ["withLeveledConsole", Logger.withLeveledConsole(Logger.formatSimple)],
  ])("%s writes nothing, and the program's own Console still does", async (_label, logger) => {
    const h = makeTelemetryHarness()
    const program = Effect.logWarning("exported").pipe(Effect.andThen(Console.log("printed")))
    expect(await underLoggers(h, [logger], program)).toEqual(["printed"])
    expect(h.logs().map((log) => log.body)).toEqual(["exported"])
  })

  // admits: integration: a logger installed both around and inside the invocation is in the set twice, once under each identity
  test("hear a line once when the handler layers the same logger again", async () => {
    const h = makeTelemetryHarness()
    const { heard, logger } = listener()
    const again = Effect.logWarning("w").pipe(Effect.provide(Logger.layer([logger], { mergeWithExisting: true })))
    await underLoggers(h, [logger], again)
    expect(heard).toEqual(["w"])
    expect(h.logs()).toHaveLength(1)
  })

  // admits: boundary-io: consumer code is handed the fiber; a credential reachable from it, or an export that logs through it, would cross to the consumer
  test("are handed nothing that holds the write token", async () => {
    const h = makeTelemetryHarness({ status: 530 })
    const seen: string[] = []
    const logger = Logger.make<unknown, void>((options) => {
      seen.push(inspect(options, { depth: 30, showHidden: true, getters: true, maxStringLength: null }))
    })
    await underLoggers(h, [logger], Effect.logError("w").pipe(Effect.withSpan("s")))
    expect(h.posts[0]?.headers.get("authorization")).toBe("hera-test-write-token")
    expect(seen).toHaveLength(1)
    expect(seen[0]).not.toContain("hera-test-write-token")
  })
})

describe("leaving an invocation", () => {
  // admits: integration: three fiber contexts; the outer invocation has ended when the fork logs, so a line left with it is lost
  test.each([
    ["a fork", (h: Harness) => forkInvocation(h.hook, "job", Effect.logWarning("inner"))],
    [
      "a nested invocation",
      (h: Harness) =>
        HeraTelemetry.run(h.telemetry, { name: "job", source: "external", waitUntil: h.waitUntil }, Effect.logWarning("inner")),
    ],
  ] as const)("%s keeps the caller's logger and exports the line once", async (_label, inner) => {
    const h = makeTelemetryHarness()
    const { heard, logger } = listener()
    const lines = await underLoggers(h, [logger, Logger.consoleJson], inner(h))
    expect(heard).toEqual(["inner"])
    expect(lines).toEqual([])
    expect(h.logs().map((log) => log.body)).toEqual(["inner"])
  })

  // admits: integration: nothing exports the fork's lines, so the caller's loggers must come back whole, console and defaults included
  test("a fork on unconfigured telemetry runs under the caller's own loggers", async () => {
    const h = makeTelemetryHarness()
    const off = makeTelemetryHarness({ sink: {} })
    const { heard, logger } = listener()
    const fork = forkInvocation({ telemetry: off.telemetry, waitUntil: h.waitUntil }, "job", Effect.logWarning("inner"))
    const lines = await underLoggers(h, [logger], fork, { mergeWithExisting: true })
    expect(heard).toEqual(["inner"])
    expect(lines).toHaveLength(1)
    expect(lines[0]).toContain("inner")
    // Only the outer invocation's own line about the missing sink; the fork's went to its caller.
    expect(h.logs().map((log) => log.body)).toEqual(["hera.telemetry.unconfigured"])
  })
})
