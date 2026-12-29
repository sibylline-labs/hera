import * as Cause from "effect/Cause"
import type * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Option from "effect/Option"
import { HeraConfig } from "../../core/config/index.js"
import type { HeraCtx, HeraTenantCtx } from "../../core/context/index.js"
import {
  type AnyHeraDefinedError,
  HeraError,
} from "../../core/errors/index.js"
import {
  HeraSchema,
  type OrgId,
  type RequestId,
} from "../../core/schema/index.js"
import { extractSafeDefectName, isCataloguedError } from "./defect.js"
import type {
  HeraBoundaryDefectLog,
  HeraRoute,
  HeraRouteInvokeOptions,
} from "./types.js"
import { RouteMethodRefusal } from "./headers.js"
import { isUpgradeResponse } from "./upgrade-response.js"

export function serializeSuccessResponse(
  value: unknown,
  status: number,
  requestId: RequestId
): Response {
  if (value instanceof Response) {
    // An upgrade carries a socket that a rebuilt `Response` would drop, and its headers are immutable.
    if (isUpgradeResponse(value)) {
      return value
    }
    const headers = new Headers(value.headers)
    if (!headers.has("cache-control")) {
      headers.set("cache-control", "no-store")
    }
    if (!headers.has("x-request-id")) {
      headers.set("x-request-id", requestId)
    }
    return new Response(value.body, {
      status: value.status,
      statusText: value.statusText,
      headers,
    })
  }

  const headers = new Headers({
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    "x-request-id": requestId,
  })

  if (status === 204 || value === undefined) {
    return new Response(
      status === 204
        ? null
        : JSON.stringify({ ok: true, request_id: requestId }),
      {
        status,
        headers,
      }
    )
  }

  if (typeof value === "object" && value !== null && !Array.isArray(value)) {
    const record = value as Record<string, unknown>
    const { ok, request_id: ownRequestId } = record
    const payload = {
      ok: typeof ok === "boolean" ? ok : true,
      ...record,
      data: value,
      request_id: typeof ownRequestId === "string" ? ownRequestId : requestId,
    }
    return new Response(JSON.stringify(payload), {
      status,
      headers,
    })
  }

  return new Response(
    JSON.stringify({
      ok: true,
      data: value,
      request_id: requestId,
    }),
    {
      status,
      headers,
    }
  )
}

export { extractSafeDefectName } from "./defect.js"

/**
 * What a route's `handle` and its effect share for one request: the one resolved request id, and
 * the ctx the effect accepted (tenant `orgId`, `service`), so the boundary log names what the
 * handler saw rather than re-deriving it from `invokeOptions`.
 */
export interface RouteBoundary {
  readonly requestId: RequestId
  orgId?: OrgId | undefined
  service?: string | undefined
  readonly onDefect?: ((entry: HeraBoundaryDefectLog) => void) | undefined
  defectReported?: boolean | undefined
}

export interface RouteDefectLogOptions {
  readonly requestId: RequestId
  readonly orgId?: OrgId | undefined
  readonly service: string
  readonly operationName: string
}

export function exitToRouteDefectLog(
  exit: Exit.Exit<unknown, unknown>,
  options: RouteDefectLogOptions
): HeraBoundaryDefectLog | undefined {
  if (Exit.isSuccess(exit)) {
    return undefined
  }

  const cause = exit.cause
  const hasDefectOrInterrupt =
    Cause.hasDies(cause) || Cause.hasInterrupts(cause)

  if (!hasDefectOrInterrupt) {
    const failOpt = Cause.findErrorOption(cause)
    if (Option.isSome(failOpt) && isCataloguedError(failOpt.value)) {
      return undefined
    }
  }

  const dieReasons = cause.reasons.filter(Cause.isDieReason)
  const firstDefect =
    dieReasons.length > 0
      ? dieReasons[0]?.defect
      : Option.getOrUndefined(Cause.findErrorOption(cause))

  return {
    level: "error",
    event: "hera.boundary.defect",
    boundary: "http",
    service: options.service,
    operation: options.operationName,
    request_id: options.requestId,
    ...(options.orgId !== undefined ? { org_id: options.orgId } : {}),
    defect_kind: Cause.hasInterrupts(cause)
      ? "interrupt"
      : Cause.hasDies(cause)
        ? "die"
        : "uncatalogued",
    defect_name: extractSafeDefectName(firstDefect),
  }
}

function resolveAllowHeader(
  err: HeraError | AnyHeraDefinedError,
  routeMethod: string | undefined
): string | undefined {
  if (err.httpStatus !== 405) {
    return undefined
  }
  if (HeraError.is(err) && err.cause instanceof RouteMethodRefusal) {
    return err.cause.allow
  }
  return routeMethod?.toUpperCase()
}

export function exitToBoundaryResponse<A>(
  exit: Exit.Exit<A, unknown>,
  options: RouteDefectLogOptions & {
    readonly status: number
    readonly method?: string | undefined
    readonly onDefect?: ((entry: HeraBoundaryDefectLog) => void) | undefined
  }
): Response {
  if (Exit.isSuccess(exit)) {
    return serializeSuccessResponse(
      exit.value,
      options.status,
      options.requestId
    )
  }

  const defectLog = exitToRouteDefectLog(exit, options)
  if (defectLog === undefined) {
    const err = Option.getOrUndefined(Cause.findErrorOption(exit.cause))
    if (HeraError.isAny(err)) {
      const allow = resolveAllowHeader(err, options.method)
      return HeraError.toResponse(err, {
        requestId: options.requestId,
        ...(allow !== undefined ? { headers: { allow } } : {}),
      })
    }
    if (HeraSchema.isHeraSchemaError(err)) {
      return HeraError.fromSchemaError(err).toResponse({
        requestId: options.requestId,
      })
    }
    if (err instanceof HeraConfig.HeraConfigError) {
      return HeraError.fromConfigError(err).toResponse({
        requestId: options.requestId,
      })
    }
  } else if (options.onDefect !== undefined) {
    try {
      options.onDefect(defectLog)
    } catch {
      // A defect callback must never reject across the HTTP route boundary.
    }
  }

  return new HeraError({
    code: "internal_unavailable",
    httpStatus: 503,
    publicMessage: "Internal service unavailable",
    requestId: options.requestId,
  }).toResponse({ requestId: options.requestId })
}

export function attachRouteProperties<A, R>(
  handle: (
    request: Request,
    options?: HeraRouteInvokeOptions<R>
  ) => Promise<Response>,
  meta: {
    readonly kind: "public" | "authed"
    readonly operationName: string
    readonly method: string | undefined
    readonly path: string | undefined
    readonly buildEffect: (
      request: Request,
      options?: HeraRouteInvokeOptions<R>
    ) => Effect.Effect<
      A,
      HeraError | AnyHeraDefinedError,
      Exclude<R, HeraCtx | HeraTenantCtx>
    >
  }
): HeraRoute<A, R> {
  const routeFn = ((
    request: Request,
    invokeOptions?: HeraRouteInvokeOptions<R>
  ) => handle(request, invokeOptions)) as HeraRoute<A, R>

  Object.defineProperties(routeFn, {
    kind: { value: meta.kind, enumerable: true },
    operationName: { value: meta.operationName, enumerable: true },
    method: { value: meta.method, enumerable: true },
    path: { value: meta.path, enumerable: true },
    handle: { value: handle, enumerable: true },
    fetch: { value: handle, enumerable: true },
    toEffect: { value: meta.buildEffect, enumerable: true },
  })

  return routeFn
}
