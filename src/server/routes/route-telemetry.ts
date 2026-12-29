import * as Effect from "effect/Effect"
import type * as Exit from "effect/Exit"
import type * as Layer from "effect/Layer"
import * as Option from "effect/Option"
import {
  type HeraCtxShape,
  HeraTenantCtx,
  type HeraTenantCtxShape,
} from "../../core/context/index.js"
import { OrgId, type RequestId } from "../../core/schema/index.js"
import { beginHooked, exitIsDefect } from "../../core/telemetry/hook.js"
import type {
  HeraTelemetryHook,
  HeraTelemetrySource,
} from "../../core/telemetry/types.js"
import { rpcCtxLayer } from "../rpc/ctx-layer.js"
import { exitToRouteDefectLog, type RouteBoundary } from "./response.js"

export function annotateAuthedRouteSpan(
  tenant: HeraTenantCtxShape
): Effect.Effect<void> {
  return Effect.annotateCurrentSpan({
    requestId: tenant.requestId,
    request_id: tenant.requestId,
    orgId: tenant.orgId,
    org_id: tenant.orgId,
    service: tenant.service,
    ...(Option.isSome(tenant.actorId)
      ? {
          actorId: tenant.actorId.value,
          actor_id: tenant.actorId.value,
        }
      : {}),
  })
}

export function prepareAuthedRouteSetup(
  requestId: RequestId,
  serviceName: string,
  operationName: string,
  invokeOptions:
    | {
        readonly tenant?: HeraTenantCtxShape | null | undefined
        readonly heraCtx?: Partial<HeraCtxShape> | undefined
      }
    | undefined,
  boundary: RouteBoundary | undefined
): {
  readonly baseCtx: HeraCtxShape
  readonly fallback: {
    readonly heraCtx: HeraCtxShape
    readonly tenantCtx: HeraTenantCtxShape | undefined
  }
  readonly reportDefect: (
    exit: Exit.Exit<unknown, unknown>
  ) => Effect.Effect<void>
} {
  const baseCtx: HeraCtxShape = {
    requestId,
    actorId: invokeOptions?.heraCtx?.actorId ?? Option.none(),
    orgId: invokeOptions?.heraCtx?.orgId ?? Option.none(),
    service:
      invokeOptions?.tenant?.service ??
      invokeOptions?.heraCtx?.service ??
      serviceName,
  }
  const fallback = resolveAuthedFallbackCtx(baseCtx, invokeOptions?.tenant)
  const reportDefect = reportRouteDefectInFiber(
    boundary,
    () => ({
      orgId:
        boundary?.orgId ??
        fallback.tenantCtx?.orgId ??
        Option.getOrUndefined(baseCtx.orgId),
      service: boundary?.service ?? baseCtx.service,
    }),
    operationName
  )
  return { baseCtx, fallback, reportDefect }
}

export function resolveAuthedFallbackCtx(
  baseCtx: HeraCtxShape,
  tenantOption: HeraTenantCtxShape | null | undefined
): {
  readonly heraCtx: HeraCtxShape
  readonly tenantCtx: HeraTenantCtxShape | undefined
} {
  const tenantCtx: HeraTenantCtxShape | undefined =
    tenantOption !== undefined &&
    tenantOption !== null &&
    OrgId.is(tenantOption.orgId)
      ? {
          ...tenantOption,
          requestId: baseCtx.requestId,
          service: tenantOption.service || baseCtx.service,
        }
      : undefined
  return {
    heraCtx:
      tenantCtx !== undefined ? HeraTenantCtx.toHeraCtx(tenantCtx) : baseCtx,
    tenantCtx,
  }
}

export function reportRouteDefectInFiber(
  boundary: RouteBoundary | undefined,
  resolveMeta: () => {
    readonly orgId: OrgId | undefined
    readonly service: string
  },
  operationName: string
): (exit: Exit.Exit<unknown, unknown>) => Effect.Effect<void> {
  return (exit) => {
    const onDefect = boundary?.onDefect
    if (
      boundary === undefined ||
      onDefect === undefined ||
      boundary.defectReported === true
    ) {
      return Effect.void
    }
    return Effect.sync(() => {
      if (boundary.defectReported === true) return
      const meta = resolveMeta()
      const defectLog = exitToRouteDefectLog(exit, {
        requestId: boundary.requestId,
        orgId: meta.orgId,
        service: meta.service,
        operationName,
      })
      if (defectLog === undefined) return
      boundary.defectReported = true
      try {
        onDefect(defectLog)
      } catch {
        // A defect callback must never replace the trapped route defect exit with a throw.
      }
    })
  }
}

export function wrapRouteWithLayerAndSpan<A, E, R, LayerOut>(
  program: Effect.Effect<A, E, R>,
  options: {
    readonly operationName: string
    readonly userLayer: Layer.Layer<LayerOut, never, never> | undefined
    readonly boundary: RouteBoundary | undefined
    readonly fallbackCtx: () => {
      readonly heraCtx: HeraCtxShape
      readonly tenantCtx: HeraTenantCtxShape | undefined
    }
    readonly reportDefect: (
      exit: Exit.Exit<unknown, unknown>
    ) => Effect.Effect<void>
  }
): Effect.Effect<A, E, Exclude<R, LayerOut>> {
  const reportWithFallback = (
    exit: Exit.Exit<unknown, unknown>
  ): Effect.Effect<void> => {
    if (
      options.boundary === undefined ||
      options.boundary.onDefect === undefined ||
      options.boundary.defectReported === true
    ) {
      return Effect.void
    }
    const { heraCtx, tenantCtx } = options.fallbackCtx()
    return Effect.provide(
      options.reportDefect(exit),
      rpcCtxLayer(heraCtx, tenantCtx)
    )
  }

  const guardedProgram =
    options.boundary?.onDefect !== undefined
      ? Effect.onExit(program, reportWithFallback)
      : program

  const withUserLayer = (
    options.userLayer !== undefined
      ? Effect.provide(guardedProgram, options.userLayer)
      : guardedProgram
  ) as Effect.Effect<A, E, Exclude<R, LayerOut>>

  const guardedOuter =
    options.boundary?.onDefect !== undefined
      ? Effect.onExit(withUserLayer, reportWithFallback)
      : withUserLayer

  return Effect.withSpan(guardedOuter, options.operationName)
}

/**
 * Runs one route request as a telemetry invocation: begun before the effect, ended with the
 * response's status (a 5xx or defect promotes the buffer). Without a hook it is a plain run.
 * The caller's `traceparent` is read only for `trace: "internal"`.
 */
export async function runRouteInvocation<A>(
  request: Request,
  name: string,
  options: { readonly telemetry?: HeraTelemetryHook | undefined; readonly trace?: HeraTelemetrySource | undefined } | undefined,
  effect: Effect.Effect<A, unknown, never>,
  respond: (exit: Exit.Exit<A, unknown>) => Response
): Promise<Response> {
  const invocation = beginHooked(options?.telemetry, {
    name,
    source: options?.trace ?? "external",
    traceparent: request.headers.get("traceparent") ?? undefined,
  })
  // hera-allow: raw-effect-run
  const exit = await Effect.runPromiseExit(invocation.provide(effect))
  const response = respond(exit)
  invocation.end({ status: response.status, defect: exitIsDefect(exit) })
  return response
}
