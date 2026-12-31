import type { HeraLogger } from "../../core/logger/types.js"
import type { RequestId } from "../../core/schema/index.js"
import { resolveRequestId } from "../routes/headers.js"
import { entry } from "./entry.js"
import { unavailableResponse } from "./unavailable.js"

/** The close a guarded WebSocket handler sends for a defect: 1011 is "internal error" (RFC 6455, 7.4.1). */
const CLOSE_CODE = 1011
const CLOSE_REASON = "internal error"

/** What the guard reads of a Durable Object: its logger, and the entries its class defines. */
interface GuardedObject {
  readonly service: string
  readonly logger: HeraLogger
  fetch?(request: Request): Response | Promise<Response>
  alarm?(info?: AlarmInvocationInfo): void | Promise<void>
  webSocketMessage?(ws: WebSocket, message: string | ArrayBuffer): void | Promise<void>
  webSocketClose?(ws: WebSocket, code: number, reason: string, wasClean: boolean): void | Promise<void>
  webSocketError?(ws: WebSocket, error: unknown): void | Promise<void>
}

type Handler = (...args: ReadonlyArray<unknown>) => unknown
/** How one call of an entry answers for a defect; without `onDefect` it rejects. */
interface Answer {
  readonly fields?: () => Readonly<Record<string, unknown>>
  readonly onDefect?: () => unknown
}
type EntryName = "fetch" | "alarm" | "webSocketMessage" | "webSocketClose" | "webSocketError"

function closeOnDefect(ws: WebSocket): void {
  try {
    ws.close(CLOSE_CODE, CLOSE_REASON)
  } catch {
    // The socket is already gone, which is what the close asks for.
  }
}

/**
 * Wraps the platform entries a Durable Object's class defines, so a throw in one reaches neither the
 * runtime nor a caller with its raw text: `fetch` answers a fixed 503, a WebSocket handler closes its
 * socket 1011, `alarm` rejects with a `HeraBoundaryDefect` and is retried.
 *
 * Each wrapper is a property of the instance over the prototype's method, which workerd dispatches to;
 * `super.alarm()` still reaches the method. An entry the class does not define is left undefined, so
 * the platform, or a `Lifecycle` installed later, sees that it is absent.
 */
export function guardDurableObjectEntries(object: GuardedObject): void {
  const guard = (name: EntryName, answer: (args: ReadonlyArray<unknown>) => Answer) => {
    const handler = object[name] as Handler | undefined
    if (typeof handler !== "function") return
    const value = (...args: ReadonlyArray<unknown>): Promise<unknown> => {
      const { fields, onDefect } = answer(args)
      const site = {
        service: object.service,
        entrypoint: `do.${name}`,
        // Read only once there is a defect to log.
        get logger() {
          return fields === undefined ? object.logger : object.logger.child(fields())
        },
      }
      return entry(site, () => handler.apply(object, [...args]), onDefect)
    }
    Object.defineProperty(object, name, { value, configurable: true, writable: true })
  }
  const closing = ([ws]: ReadonlyArray<unknown>): Answer => ({ onDefect: () => closeOnDefect(ws as WebSocket) })

  guard("fetch", ([request]) => {
    let id: RequestId | undefined
    // One id for the line and the answer, minted only when a defect needs it.
    const requestId = () => (id ??= resolveRequestId(request as Request))
    return { fields: () => ({ requestId: requestId() }), onDefect: () => unavailableResponse(requestId()) }
  })
  guard("alarm", () => ({}))
  guard("webSocketMessage", closing)
  guard("webSocketClose", closing)
  guard("webSocketError", closing)
}
