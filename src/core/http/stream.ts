import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import {
  buildRequestHeaders,
  type HeraHttpRedirect,
  type HeraHttpRequestOptions,
  type HttpMethod,
  isRedirectResponse,
  readBytesBounded,
  serializeRequestBody,
} from "./body-reader.js"
import {
  DEFAULT_HTTP_TIMEOUT_MS,
  DEFAULT_STREAM_IDLE_TIMEOUT_MS,
  type HeraHttpError,
  makeIdleTimeoutHttpError,
  makeNetworkHttpError,
  makeRedirectRefusedHttpError,
  makeStatusHttpError,
  makeTimeoutHttpError,
  type RateLimitedError,
} from "./errors.js"
import { cancelBody, closeUpgradeSocket, makeRefusedReplyError, toFetchRedirect } from "./exchange-parts.js"
import { liveBody } from "./stream-body.js"

/** The longest delay `setTimeout` takes; a longer one fires at once. */
const MAX_TIMER_MS = 2 ** 31 - 1

export interface HeraHttpStreamOptions
  extends Pick<HeraHttpRequestOptions, "url" | "method" | "headers" | "fetch" | "nowMs"> {
  /** As for `HeraHttp.request`, or a `ReadableStream` that is sent as it is read. */
  readonly body?: HeraHttpRequestOptions["body"] | ReadableStream<Uint8Array>
  /**
   * From the call to an accepted reply, in milliseconds (default `10_000`). It covers connect, the
   * headers and a refused reply's error body, and never the live body.
   */
  readonly headerTimeoutMs?: number | undefined
  /** The longest wait for the next body chunk while a read is waiting, in milliseconds (default `60_000`). */
  readonly idleTimeoutMs?: number | undefined
  /** Aborting it ends the exchange at any point; a live body fails with `signal.reason`. */
  readonly signal?: AbortSignal | undefined
  /** `"refuse"`, `"error"` and `"manual"` all fail a 3xx with `RedirectRefused`. By default the runtime follows it. */
  readonly redirect?: HeraHttpRedirect | undefined
  /**
   * For a proxy: answers every status from 200 up as the live reply, a 3xx unfollowed, whatever
   * `redirect` says. On Bun the body is the bytes as sent; other runtimes may have decoded it, so
   * drop `content-encoding` and `content-length` there before you forward the headers.
   */
  readonly relay?: boolean | undefined
  /** Bun only: the unix socket to connect to. Elsewhere the runtime's own `fetch` fails before it sends. */
  readonly unix?: string | undefined
}

function assertDeadline(name: string, value: number): void {
  if (!(Number.isInteger(value) && value > 0 && value <= MAX_TIMER_MS)) {
    throw new RangeError(`HeraHttp.stream: ${name} must be an integer from 1 to ${MAX_TIMER_MS}`)
  }
}

const isBun = (): boolean => (globalThis as { readonly Bun?: unknown }).Bun !== undefined

function requestInit(options: HeraHttpStreamOptions, method: HttpMethod, signal: AbortSignal): RequestInit {
  const { body, unix } = options
  const streamed = body instanceof ReadableStream
  const { serialized, isJson } = streamed ? { serialized: body, isJson: false } : serializeRequestBody(body)
  const redirect = options.relay === true ? "manual" : toFetchRedirect(options.redirect)
  const init = {
    method,
    headers: buildRequestHeaders(options.headers, isJson),
    signal,
    ...(serialized !== undefined ? { body: serialized } : {}),
    ...(streamed ? { duplex: "half" } : {}),
    ...(redirect !== undefined ? { redirect } : {}),
    ...(unix !== undefined ? { unix } : {}),
    // Bun ends a body that is silent for five minutes on its own; `idleTimeoutMs` decides that here.
    ...(isBun() ? { timeout: false, decompress: options.relay !== true } : {}),
  }
  return init as RequestInit
}

/** One controller for the whole exchange, and the two things that abort it before the body starts. */
function openExchange(headerTimeoutMs: number, signal: AbortSignal | undefined) {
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

/**
 * Sends a request and answers the live `Response` once its headers are in, for an event stream, a
 * long poll or a proxy. Its body arrives chunk by chunk and has no size cap.
 *
 * Fails before the body with `HeraHttpError` (`Timeout` past `headerTimeoutMs`, `NetworkError`,
 * `RedirectRefused`, `HttpStatusError` with a bounded body) or `RateLimitedError`; it never
 * retries. After that a failure reaches whoever reads the body: a `HeraHttpError` with the slug
 * `http-idle-timeout` when nothing arrives for `idleTimeoutMs`, a `NetworkError` when the transport
 * fails, or `signal.reason`.
 *
 * The caller owns the reply: read the body to its end, cancel it, or abort `signal`. Interrupting
 * the Effect stops the exchange only until it has answered. A deadline that is not an integer from
 * 1 to 2147483647 is a defect.
 */
export function stream(options: HeraHttpStreamOptions): Effect.Effect<Response, RateLimitedError | HeraHttpError> {
  return Effect.suspend(() => {
    const { url, signal, relay } = options
    const method: HttpMethod = options.method ?? "GET"
    const headerTimeoutMs = options.headerTimeoutMs ?? DEFAULT_HTTP_TIMEOUT_MS
    const idleTimeoutMs = options.idleTimeoutMs ?? DEFAULT_STREAM_IDLE_TIMEOUT_MS
    assertDeadline("headerTimeoutMs", headerTimeoutMs)
    assertDeadline("idleTimeoutMs", idleTimeoutMs)
    if (options.unix !== undefined && options.fetch === undefined && !isBun()) {
      // Such a runtime ignores the option and would send the request over TCP to the URL's host.
      return Effect.fail(makeNetworkHttpError(url, method, new TypeError("A unix socket needs Bun's fetch")))
    }
    const fetchImpl = options.fetch ?? globalThis.fetch

    return Effect.acquireUseRelease(
      Effect.sync(() => openExchange(headerTimeoutMs, signal)),
      (state) =>
        Effect.gen(function* () {
          const { controller } = state
          const failed = (cause: unknown, status?: number) =>
            state.isLate()
              ? makeTimeoutHttpError(url, method, headerTimeoutMs)
              : makeNetworkHttpError(url, method, cause, status)

          const res = yield* Effect.tryPromise({
            try: () => fetchImpl(url, requestInit(options, method, controller.signal)),
            catch: (cause) => failed(cause),
          })

          if (res.status >= 100 && res.status < 200) {
            closeUpgradeSocket(res)
            cancelBody(res)
            return yield* makeStatusHttpError(url, method, res.status, "")
          }
          // Status 0 is an `opaqueredirect`, which hides the reply even from a relay.
          const refusesRedirect = relay === true ? res.status === 0 : toFetchRedirect(options.redirect) === "manual"
          if (refusesRedirect && isRedirectResponse(res)) {
            cancelBody(res)
            return yield* makeRedirectRefusedHttpError(url, method, res.status)
          }
          if (relay !== true && (res.status < 200 || res.status >= 300)) {
            const refused = yield* Effect.tryPromise({
              try: () => readBytesBounded(res.body, undefined, controller.signal),
              catch: (cause) => failed(cause, res.status),
            })
            const text = new TextDecoder().decode(refused.bytes)
            return yield* makeRefusedReplyError(url, method, res, text, (options.nowMs ?? Date.now)())
          }

          state.stopTimer()
          // The timer can fire after the headers and before this line.
          if (state.isLate()) {
            cancelBody(res)
            return yield* makeTimeoutHttpError(url, method, headerTimeoutMs)
          }
          if (res.body === null) {
            state.unlink()
            return res
          }
          const body = liveBody(res.body, {
            controller,
            idleTimeoutMs,
            onIdle: () => makeIdleTimeoutHttpError(url, method, idleTimeoutMs, res.status),
            onFailure: (cause) => makeNetworkHttpError(url, method, cause, res.status),
            onEnd: state.unlink,
          })
          return new Response(body, { status: res.status, statusText: res.statusText, headers: res.headers })
        }),
      (state, exit) =>
        Effect.sync(() => {
          state.stopTimer()
          if (Exit.isSuccess(exit)) return
          state.unlink()
          state.controller.abort()
        })
    )
  })
}
