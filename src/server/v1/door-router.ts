import type { HeraTelemetryHook, HeraTelemetrySource } from "../../core/telemetry/types.js"
import type { DoorSpec } from "../../core/v1/descriptors.js"
import { router } from "../routes/router.js"
import type { HeraRoute, HeraRouteInvokeOptions } from "../routes/types.js"
import { freezeDoorSpec } from "./freeze.js"

/** Options for `doorRouter(door, routes, options?)`. */
export interface DoorRouterOptions {
  /** Joined in front of every route's `path`, e.g. `"/v1"`. */
  readonly prefix?: string | undefined
  /** Replaces the default `404 route_not_found` problem response. */
  readonly notFound?: ((request: Request) => Response | Promise<Response>) | undefined
  /** Replaces the default `405 method_not_allowed` problem response; `allow` is in table order. */
  readonly methodNotAllowed?:
    | ((request: Request, allow: ReadonlyArray<string>) => Response | Promise<Response>)
    | undefined
  /** Default telemetry hook attached to every request routed through this door. */
  readonly telemetry?: HeraTelemetryHook | undefined
  /**
   * Default trace trust boundary. Defaults to `"internal"` for `exposure: "binding"` doors and
   * `"external"` for `"public"` / `"webhook"` doors.
   */
  readonly trace?: HeraTelemetrySource | undefined
}

/** Executable HTTP door router carrying its frozen Pragma v1 `DoorSpec` on `.door`. */
export interface DoorRouter<D extends DoorSpec = DoorSpec, R = never> {
  (request: Request, options?: HeraRouteInvokeOptions<R>): Promise<Response>
  readonly routes: ReadonlyArray<HeraRoute<unknown, R>>
  readonly door: D
}

/**
 * Binds a `defineDoor` descriptor, `Hera.router` route table, and door telemetry defaults into
 * one single entity.
 */
export function doorRouter<const D extends DoorSpec, R = never>(
  door: D,
  routes: ReadonlyArray<HeraRoute<unknown, R>>,
  options?: DoorRouterOptions
): DoorRouter<D, R> {
  const frozenDoor = freezeDoorSpec(door)
  const defaultTrace: HeraTelemetrySource =
    options?.trace ?? (frozenDoor.exposure === "binding" ? "internal" : "external")

  const base = router(routes, {
    ...(options?.prefix === undefined ? {} : { prefix: options.prefix }),
    ...(options?.notFound === undefined ? {} : { notFound: options.notFound }),
    ...(options?.methodNotAllowed === undefined
      ? {}
      : { methodNotAllowed: options.methodNotAllowed }),
  })

  const dispatch = (
    request: Request,
    invokeOptions?: HeraRouteInvokeOptions<R>
  ): Promise<Response> => {
    const telemetry = invokeOptions?.telemetry ?? options?.telemetry
    const trace = invokeOptions?.trace ?? defaultTrace
    return base(request, {
      ...invokeOptions,
      ...(telemetry === undefined ? {} : { telemetry }),
      trace,
    })
  }

  return Object.assign(dispatch, { routes, door: frozenDoor })
}
