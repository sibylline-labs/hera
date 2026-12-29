import * as Console from "effect/Console"
import * as Context from "effect/Context"
import type * as Fiber from "effect/Fiber"
import * as Logger from "effect/Logger"

type AnyLogger = Logger.Logger<unknown, unknown>
type LoggerSet = ReadonlySet<AnyLogger>

/** The loggers a logger that an invocation installed took the place of; they return on the way out. */
const STANDS_FOR = Symbol("@sibylline-labs/hera/telemetry/StandsFor")

/**
 * Effect's own defaults. The console logger would write each exported line a second time.
 * `tracerLogger` would copy it onto the current span as an event, with the raw text of its cause,
 * past the exception redaction.
 */
const EFFECT_DEFAULTS: LoggerSet = new Set<AnyLogger>([Logger.defaultLogger, Logger.tracerLogger])

const nothing = (): void => undefined

const SILENT_CONSOLE: Console.Console = {
  assert: nothing,
  clear: nothing,
  count: nothing,
  countReset: nothing,
  debug: nothing,
  dir: nothing,
  dirxml: nothing,
  error: nothing,
  group: nothing,
  groupCollapsed: nothing,
  groupEnd: nothing,
  info: nothing,
  log: nothing,
  table: nothing,
  time: nothing,
  timeEnd: nothing,
  timeLog: nothing,
  trace: nothing,
  warn: nothing,
}

function standingFor(logger: AnyLogger, replaced: ReadonlyArray<AnyLogger>): AnyLogger {
  return Object.assign(logger, { [STANDS_FOR]: replaced })
}

/** `fiber` as a logger reads it, except that Effect's `Console` is silent. The fiber itself is untouched. */
function withSilentConsole(fiber: Fiber.Fiber<unknown, unknown>): Fiber.Fiber<unknown, unknown> {
  return Object.create(fiber, {
    context: { value: Context.add(fiber.context, Console.Console, SILENT_CONSOLE) },
  }) as Fiber.Fiber<unknown, unknown>
}

/**
 * `logger` without its console writes: every console logger Effect builds looks `Console` up on the
 * fiber it is handed. It stays quiet when the same logger was layered again inside the invocation,
 * so that one alone hears the line.
 */
function quieted(logger: AnyLogger): AnyLogger {
  const quiet = Logger.make<unknown, unknown>((options) =>
    options.fiber.getRef(Logger.CurrentLoggers).has(logger)
      ? undefined
      : logger.log({ ...options, fiber: withSilentConsole(options.fiber) })
  )
  return standingFor(quiet, [logger])
}

/** `current` as it was before any invocation: Effect's defaults back, each quieted logger itself again. */
export function leaveLoggers(current: LoggerSet): LoggerSet {
  return new Set(
    [...current].flatMap((logger) => (Reflect.get(logger, STANDS_FOR) as ReadonlyArray<AnyLogger> | undefined) ?? [logger])
  )
}

/**
 * The loggers that run inside an exporting invocation: `capture` in place of Effect's defaults, then
 * every other logger of `current`, quieted. An outer invocation's capture is dropped.
 */
export function enterLoggers(
  current: LoggerSet,
  capture: (options: Logger.Options<unknown>) => void
): LoggerSet {
  const outside = [...leaveLoggers(current)]
  const own = standingFor(Logger.make(capture), outside.filter((logger) => EFFECT_DEFAULTS.has(logger)))
  return new Set([own, ...outside.filter((logger) => !EFFECT_DEFAULTS.has(logger)).map(quieted)])
}
