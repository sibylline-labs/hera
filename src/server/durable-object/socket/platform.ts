import { utf8Bytes } from "../outbox/send-chunks.js"

/** The platform calls that can throw, each wrapped so one bad socket stops nothing. */

const MAX_CLOSE_REASON_BYTES = 123
/** Codes the protocol keeps for itself: `close` throws on them. */
const RESERVED_CODES: ReadonlySet<number> = new Set([1004, 1005, 1006, 1015])

/** `getWebSockets` also lists a socket that is closing, until its close handler returns. */
export const isOpen = (ws: WebSocket): boolean => ws.readyState === 1

export const isCloseCode = (code: number): boolean =>
  Number.isInteger(code) && code >= 1000 && code <= 4999 && !RESERVED_CODES.has(code)

/** Throws for a close the platform would refuse, which would leave the socket open. */
export function assertClose(code: number, reason: string): void {
  if (!isCloseCode(code)) throw new RangeError("HeraDurableSocket: the close code is not one a socket can be closed with")
  if (utf8Bytes(reason) > MAX_CLOSE_REASON_BYTES) {
    throw new RangeError(`HeraDurableSocket: the close reason must be at most ${MAX_CLOSE_REASON_BYTES} bytes`)
  }
}

/** Closes an open socket with a checked code and reason; answers whether this call closed it. */
export function closeQuietly(ws: WebSocket, code: number, reason: string): boolean {
  if (!isOpen(ws)) return false
  try {
    ws.close(code, reason)
    return true
  } catch {
    return false
  }
}

/** Finishes a close the client started. The socket is no longer open, and may already be answered. */
export function answerClose(ws: WebSocket, code: number): void {
  try {
    ws.close(isCloseCode(code) ? code : 1000, "")
  } catch {
    // Already gone.
  }
}

/** Sends to an open socket. One that throws is dead: it is closed, and the answer is false. */
export function sendText(ws: WebSocket, text: string): boolean {
  if (!isOpen(ws)) return false
  try {
    ws.send(text)
    return true
  } catch {
    closeQuietly(ws, 1011, "send failed")
    return false
  }
}
