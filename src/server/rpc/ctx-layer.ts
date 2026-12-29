import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Option from "effect/Option"
import {
  HeraCtx,
  type HeraCtxShape,
  type HeraPublicCtx,
  HeraTenantCtx,
  type HeraTenantCtxShape,
} from "../../core/context/index.js"
import { type HeraLogger, HeraLoggerService } from "../../core/logger/index.js"

/** `logger` with the call's ids bound over its own; an id the call lacks is left as bound. */
function bindCallIds(logger: HeraLogger, ctx: HeraCtxShape): HeraLogger {
  return logger.child({
    request_id: ctx.requestId,
    ...(Option.isSome(ctx.orgId) ? { org_id: ctx.orgId.value } : {}),
    ...(Option.isSome(ctx.actorId) ? { actor_id: ctx.actorId.value } : {}),
  })
}

/**
 * The context layer of one call: an RPC method's, or a route's. A `HeraLoggerService` provided outside it (by the method's
 * `spec.layer`) becomes the context's logger with the call's ids bound over it, so its sink, bound
 * fields and redaction rules hold for every line of the call. It wins over a logger the caller's
 * tenant meta carries: a callee's redaction rules are never dropped. With none outside, the
 * context builds its own logger.
 */
export function rpcCtxLayer(
  heraCtx: HeraCtxShape,
  tenantCtx: HeraTenantCtxShape
): Layer.Layer<HeraTenantCtx | HeraCtx | HeraPublicCtx | HeraLoggerService>
export function rpcCtxLayer(
  heraCtx: HeraCtxShape,
  tenantCtx: HeraTenantCtxShape | undefined
): Layer.Layer<HeraCtx | HeraPublicCtx | HeraLoggerService>
export function rpcCtxLayer(
  heraCtx: HeraCtxShape,
  tenantCtx: HeraTenantCtxShape | undefined
): Layer.Layer<HeraTenantCtx | HeraCtx | HeraPublicCtx | HeraLoggerService> {
  return Layer.unwrap(
    Effect.map(
      Effect.serviceOption(HeraLoggerService),
      (
        outer
      ): Layer.Layer<HeraTenantCtx | HeraCtx | HeraPublicCtx | HeraLoggerService> => {
        if (tenantCtx !== undefined) {
          return HeraTenantCtx.layer(
            Option.isSome(outer) ? { ...tenantCtx, logger: outer.value } : tenantCtx
          )
        }
        return HeraCtx.layer(
          Option.isSome(outer)
            ? { ...heraCtx, logger: bindCallIds(outer.value, heraCtx) }
            : heraCtx
        ) as Layer.Layer<HeraTenantCtx | HeraCtx | HeraPublicCtx | HeraLoggerService>
      }
    )
  )
}
