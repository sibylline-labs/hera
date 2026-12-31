import type {
  HeraAuthedCtx,
  HeraPublicCtx,
  HeraTenantCtx,
} from "../../core/context/index.js"

/** `R` without the `Refused` context tags; an unconstrained `unknown` could hide one, so it is refused whole. */
type RefuseEnv<R, Refused> = 0 extends 1 & R
  ? R
  : [unknown] extends [R]
    ? never
    : Exclude<R, Refused>

/**
 * Compile-time capability filter for `Hera.publicRoute` spec handlers: allows any Effect
 * requirement `R` (`never`, `HeraPublicCtx`, `HeraCtx`, or custom `invokeOptions.layer` services)
 * except `HeraAuthedCtx`, `HeraTenantCtx`, and unconstrained `unknown`.
 */
export type HeraPublicRouteAllowedEnv<R> = RefuseEnv<R, HeraAuthedCtx | HeraTenantCtx>

/**
 * Compile-time capability filter for `Hera.authedRoute` spec handlers: the route provides
 * `HeraTenantCtx` and no `HeraAuthedCtx`, so a handler requiring `HeraAuthedCtx` (or an
 * unconstrained `unknown`) does not compile.
 */
export type HeraAuthedRouteAllowedEnv<R> = RefuseEnv<R, HeraAuthedCtx>

export type HeraPublicRouteEnv = HeraPublicCtx
export type HeraAuthedRouteEnv = HeraPublicCtx | HeraTenantCtx
export type HeraTenantRouteEnv = HeraPublicCtx | HeraTenantCtx
