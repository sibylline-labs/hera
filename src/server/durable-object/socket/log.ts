import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import { HeraLoggerService } from "../../../core/logger/index.js"

/** The stable messages, and the `event`, of the lines a socket helper logs. None carries frame content. */
export const HERA_SOCKET_FRAME_REFUSED = "hera.socket.frame_refused"
export const HERA_SOCKET_ATTACHMENT_UNREADABLE = "hera.socket.attachment_unreadable"
export const HERA_SOCKET_HANDLER_FAILED = "hera.socket.handler_failed"
export const HERA_SOCKET_ERRORED = "hera.socket.errored"

export function logSocket(
  level: "warn" | "error",
  event: string,
  fields: Readonly<Record<string, string>> = {}
): Effect.Effect<void> {
  const all = { event, ...fields }
  return Effect.flatMap(Effect.serviceOption(HeraLoggerService), (logger) =>
    Option.isSome(logger)
      ? logger.value[level](event, all)
      : Effect.annotateLogs(level === "warn" ? Effect.logWarning(event) : Effect.logError(event), all)
  )
}
