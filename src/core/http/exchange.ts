import * as Effect from "effect/Effect"
import {
  type BoundedBytesResult,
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
  DEFAULT_MAX_RESPONSE_BYTES,
  type HeraHttpError,
  makeNetworkHttpError,
  makePayloadTooLargeHttpError,
  makeRateLimitedHttpError,
  makeRedirectRefusedHttpError,
  makeStatusHttpError,
  makeTimeoutHttpError,
  type RateLimitedError,
} from "./errors.js"
import { extractBodyRetryAfter, parseRetryAfter } from "./retry-after.js"

const TIMEOUT_REASON = Symbol.for("@sibylline-labs/hera/HeraHttpTimeout")

function toFetchRedirect(
  redirect: HeraHttpRedirect | undefined
): "follow" | "manual" | undefined {
  return redirect === "refuse" || redirect === "error" ? "manual" : redirect
}

function closeUpgradeSocket(res: Response): void {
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
function cancelBody(res: Response): void {
  void res.body?.cancel().catch(() => {})
}

/** A completed 2xx exchange, or a 3xx under `redirect: "manual"` with `allowRedirect: true` (body unread, empty). */
export interface HeraHttpExchange {
  readonly url: string
  readonly method: HttpMethod
  readonly res: Response
  readonly body: BoundedBytesResult
}

const EMPTY_BODY: BoundedBytesResult = {
  bytes: new Uint8Array(0),
  truncated: false,
  byteLength: 0,
}

/**
 * The whole-exchange core shared by `HeraHttp.request` and `HeraHttp.requestBytes`:
 * one `AbortController` timeout spanning connect, headers, the bounded body read and
 * `finish`; a declared-length pre-check; `1xx` (`101` upgrade included) cancels the
 * stream/socket unread and fails `HttpStatusError` immediately; `429` → `RateLimitedError`
 * (never auto-retried); non-2xx → `HttpStatusError`. Under `redirect: "refuse"`, `"error"`,
 * or `"manual"` `fetch` runs with `"manual"` and any 3xx fails `RedirectRefused`, unless
 * `redirect: "manual"` is paired with `allowRedirect: true` (and `schema: undefined`),
 * which skips body reading and reaches `finish` with an empty body so the caller can
 * re-check `location`.
 */
export function exchange<A>(
  options: HeraHttpRequestOptions<never>,
  finish: (
    exchanged: HeraHttpExchange
  ) => Effect.Effect<A, RateLimitedError | HeraHttpError>
): Effect.Effect<A, RateLimitedError | HeraHttpError> {
  const method: HttpMethod = options.method ?? "GET"
  const url = options.url
  const timeoutMs = options.timeoutMs ?? DEFAULT_HTTP_TIMEOUT_MS
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_RESPONSE_BYTES
  const onMaxBytes = options.onMaxBytes ?? "fail"
  const fetchImpl = options.fetch ?? globalThis.fetch
  const nowFn = options.nowMs ?? Date.now

  return Effect.acquireUseRelease(
    Effect.sync(() => {
      const controller = new AbortController()
      let timedOut = false
      // Aborts the fetch from outside the fiber; `cleanup` clears it.
      // @effect-diagnostics-next-line globalTimersInEffect:off
      const timer = setTimeout(() => {
        timedOut = true
        controller.abort(TIMEOUT_REASON)
      }, timeoutMs)
      return {
        controller,
        isTimedOut: () =>
          timedOut || controller.signal.reason === TIMEOUT_REASON,
        cleanup: () => {
          clearTimeout(timer)
          if (!controller.signal.aborted) {
            controller.abort()
          }
        },
      }
    }),
    (state) =>
      Effect.gen(function* () {
        const { serialized, isJson } = serializeRequestBody(options.body)
        const headers = buildRequestHeaders(options.headers, isJson)

        const fetchRedirect = toFetchRedirect(options.redirect)
        const res = yield* Effect.tryPromise({
          try: () =>
            fetchImpl(url, {
              method,
              headers,
              ...(serialized !== undefined ? { body: serialized } : {}),
              ...(fetchRedirect !== undefined
                ? { redirect: fetchRedirect }
                : {}),
              signal: state.controller.signal,
            }),
          catch: (cause) =>
            state.isTimedOut()
              ? makeTimeoutHttpError(url, method, timeoutMs)
              : makeNetworkHttpError(url, method, cause),
        })

        const isRedirect = isRedirectResponse(res)
        if (
          options.redirect === "manual" &&
          options.allowRedirect === true &&
          options.schema === undefined &&
          isRedirect
        ) {
          cancelBody(res)
          return yield* finish({ url, method, res, body: EMPTY_BODY })
        }
        if (
          (options.redirect === "refuse" ||
            options.redirect === "error" ||
            options.redirect === "manual") &&
          isRedirect
        ) {
          cancelBody(res)
          return yield* makeRedirectRefusedHttpError(url, method, res.status)
        }

        if (res.status >= 100 && res.status < 200) {
          closeUpgradeSocket(res)
          cancelBody(res)
          return yield* makeStatusHttpError(url, method, res.status, "")
        }

        const contentLengthHeader = res.headers.get("content-length")
        if (onMaxBytes === "fail" && contentLengthHeader !== null) {
          const declaredBytes = Number(contentLengthHeader)
          if (Number.isFinite(declaredBytes) && declaredBytes > maxBytes) {
            cancelBody(res)
            return yield* makePayloadTooLargeHttpError(
              url,
              method,
              res.status,
              maxBytes
            )
          }
        }

        const body = yield* Effect.tryPromise({
          try: () =>
            readBytesBounded(res.body, maxBytes, state.controller.signal),
          catch: (cause) =>
            state.isTimedOut()
              ? makeTimeoutHttpError(url, method, timeoutMs)
              : makeNetworkHttpError(url, method, cause, res.status),
        })
        const text = () => new TextDecoder().decode(body.bytes)

        if (res.status === 429) {
          const nowMs = nowFn()
          const fromHeader = parseRetryAfter(
            res.headers.get("retry-after"),
            nowMs
          )
          const resolved =
            fromHeader.retryAfterSeconds !== null
              ? fromHeader
              : extractBodyRetryAfter(text(), nowMs)
          return yield* makeRateLimitedHttpError(url, method, resolved, text())
        }

        if (body.truncated && onMaxBytes === "fail") {
          return yield* makePayloadTooLargeHttpError(
            url,
            method,
            res.status,
            maxBytes,
            text()
          )
        }

        if (res.status < 200 || res.status >= 300) {
          return yield* makeStatusHttpError(url, method, res.status, text())
        }

        return yield* finish({ url, method, res, body })
      }),
    (state) => Effect.sync(() => state.cleanup())
  )
}
