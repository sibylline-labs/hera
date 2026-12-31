/** What `exchange` and `stream` share about a reply that is not a plain 2xx. */
import type { HeraHttpRedirect } from "./body-reader.js"
import { type HeraHttpError, makeRateLimitedHttpError, makeStatusHttpError, type RateLimitedError } from "./errors.js"
import { extractBodyRetryAfter, parseRetryAfter } from "./retry-after.js"

/** The `redirect` to hand `fetch`: a refusing policy is `"manual"`, since workerd rejects `"error"`. */
export function toFetchRedirect(
  redirect: HeraHttpRedirect | undefined
): "follow" | "manual" | undefined {
  return redirect === "refuse" || redirect === "error" ? "manual" : redirect
}

/** One controller for the whole exchange, and the two things that abort it before the body starts. */
export function openExchange(headerTimeoutMs: number, signal: AbortSignal | undefined) {
  const controller = new AbortController()
  let late = false
  const timer = setTimeout(() => {
    late = true
    controller.abort()
  }, headerTimeoutMs)
  const forward = () => controller.abort(signal?.reason)
  if (signal?.aborted) forward()
  else signal?.addEventListener("abort", forward, { once: true })
  return {
    controller,
    isLate: () => late,
    stopTimer: () => clearTimeout(timer),
    unlink: () => signal?.removeEventListener("abort", forward),
  }
}

/** Closes the socket a `101` reply holds, which cancelling its body does not. */
export function closeUpgradeSocket(res: Response): void {
  const ws = (
    res as {
      readonly webSocket?: {
        readonly accept?: () => void
        readonly close?: (code?: number) => void
      } | null
    }
  ).webSocket
  if (ws === null || ws === undefined) {
    return
  }
  try {
    ws.accept?.()
  } catch {
    // Socket may already be accepted or closed by the runtime
  }
  try {
    ws.close?.(1000)
  } catch {
    // Ignore close errors during teardown
  }
}

/** Not awaited: a source whose own `cancel` never settles must not hold the exchange past `timeoutMs`. */
export function cancelBody(res: Response): void {
  void res.body?.cancel().catch(() => {})
}

/** The error for a refused reply whose bounded body is `text`: `429` is `RateLimitedError`, the rest `HttpStatusError`. */
export function makeRefusedReplyError(
  url: string,
  method: string,
  res: Pick<Response, "status" | "headers">,
  text: string,
  nowMs: number
): RateLimitedError | HeraHttpError {
  if (res.status !== 429) return makeStatusHttpError(url, method, res.status, text)
  const fromHeader = parseRetryAfter(res.headers.get("retry-after"), nowMs)
  const resolved = fromHeader.retryAfterSeconds !== null ? fromHeader : extractBodyRetryAfter(text, nowMs)
  return makeRateLimitedHttpError(url, method, resolved, text)
}
