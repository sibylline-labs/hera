/**
 * Which other sites may read a door's replies.
 *
 * Invariants:
 *  - `Access-Control-Allow-Origin` names the caller's own origin, and only when a registry knows it. It is
 *    never `*`, and never what the inner reply said.
 *  - It goes on last, after any shared cache and after every refusal, so no stored reply can hold one.
 *  - A lookup that fails counts as not registered. Nothing here limits how long one takes: a limit belongs in
 *    `isRegistered`, and running out counts as a failure.
 *  - Every reply says it depends on `Origin`, allowed or not. That is for caches further on:
 *    Cloudflare's own ignores it (`origin-free-edge-cache.ts`).
 *  - `Access-Control-Allow-Credentials` is never sent: a caller proves itself with a bearer, not a cookie.
 */
import * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"
import { HeraError } from "../../core/errors/index.js"
import { AppOrigin, isLoopbackOrigin } from "./app-origin.js"

/** Not exported as a value: `registeredOrigin` is the one place that makes one. */
const RegisteredOrigin = AppOrigin.pipe(Schema.brand("RegisteredOrigin"))
export type RegisteredOrigin = typeof RegisteredOrigin.Type

/** Whether an active app registered this exact origin. A failure counts as no. */
export type HeraIsRegisteredOrigin = (origin: AppOrigin) => Effect.Effect<boolean, unknown>

export interface HeraCorsPolicy {
  readonly isRegistered: HeraIsRegisteredOrigin
  /** Whether `http://localhost` may be looked up at all (default `false`). */
  readonly allowLoopback?: boolean | undefined
  /** The methods a preflight is told. */
  readonly methods: ReadonlyArray<string>
  /** The request headers a preflight is told. */
  readonly requestHeaders: ReadonlyArray<string>
  /** The reply headers a page may read, beside the ones browsers always show. */
  readonly exposeHeaders?: ReadonlyArray<string> | undefined
  /** How long a browser may keep a preflight's answer (default 600 s). */
  readonly maxAgeSeconds?: number | undefined
}

const GRANTS = ["access-control-allow-origin", "access-control-allow-credentials", "access-control-expose-headers"]

/** The caller's origin once the registry knows it, or `null`. It never fails. */
export const registeredOrigin = (
  isRegistered: HeraIsRegisteredOrigin,
  request: Request,
  options?: Pick<HeraCorsPolicy, "allowLoopback">
): Effect.Effect<RegisteredOrigin | null> => {
  const origin = request.headers.get("origin")
  if (!Schema.is(AppOrigin)(origin)) return Effect.succeed(null)
  if (isLoopbackOrigin(origin) && options?.allowLoopback !== true) return Effect.succeed(null)
  return Effect.suspend(() => isRegistered(origin)).pipe(
    Effect.map((registered) => (registered === true ? RegisteredOrigin.make(origin) : null)),
    Effect.catchCause(() => Effect.succeed(null))
  )
}

function varyByOrigin(headers: Headers): void {
  const named = (headers.get("vary") ?? "").split(",").map((name) => name.trim().toLowerCase())
  if (!named.includes("origin") && !named.includes("*")) headers.append("vary", "Origin")
}

/** The reply as this caller may see it. A WebSocket upgrade has no reply to read and passes unchanged. */
export function withCors(
  reply: Response,
  origin: RegisteredOrigin | null,
  options?: Pick<HeraCorsPolicy, "exposeHeaders">
): Response {
  if (reply.status === 101) return reply
  const headers = new Headers(reply.headers)
  for (const name of GRANTS) headers.delete(name)
  varyByOrigin(headers)
  if (origin !== null) {
    headers.set("access-control-allow-origin", origin)
    const exposed = options?.exposeHeaders ?? []
    if (exposed.length > 0) headers.set("access-control-expose-headers", exposed.join(", "))
  }
  return new Response(reply.body, { status: reply.status, statusText: reply.statusText, headers })
}

const isPreflight = (request: Request): boolean =>
  request.method === "OPTIONS" && request.headers.has("access-control-request-method")

/** An unregistered caller is told the same, less the one header that lets it in. */
const preflightReply = (policy: HeraCorsPolicy): Response =>
  new Response(null, {
    status: 204,
    headers: {
      "access-control-allow-methods": policy.methods.join(", "),
      "access-control-allow-headers": policy.requestHeaders.join(", "),
      "access-control-max-age": String(policy.maxAgeSeconds ?? 600),
    },
  })

/**
 * A door that answers other sites. `respond` answers a preflight itself, and dresses whatever `serve`
 * answers for the caller who asked. `serve` has turned its own failures into replies; a defect becomes
 * a dressed 503 that says nothing of its cause, which `onDefect` is given.
 */
export const exactOriginCors = (
  policy: HeraCorsPolicy & { readonly onDefect?: ((cause: unknown) => Effect.Effect<void>) | undefined }
) => ({
  respond: <R>(request: Request, serve: Effect.Effect<Response, never, R>): Effect.Effect<Response, never, R> => {
    const reply = isPreflight(request)
      ? Effect.sync(() => preflightReply(policy))
      : Effect.catchDefect(serve, (defect) =>
          Effect.as(
            policy.onDefect?.(defect) ?? Effect.void,
            HeraError.serviceUnavailable("The service is unavailable").toResponse()
          )
        )
    return Effect.zipWith(registeredOrigin(policy.isRegistered, request, policy), reply, (origin, inner) =>
      withCors(inner, origin, policy)
    )
  },
})
