import type { ClientSpec } from "../../core/v1/descriptors.js"
import type { DoorSrn, SvcSrn } from "../../core/v1/srn.js"
import { serviceSlugFromSrn } from "../../core/v1/srn-helpers.js"
import { rpcClient } from "../rpc/client.js"
import type {
  HeraRpcClient,
  HeraRpcClientBinding,
  HeraRpcClientOptions,
} from "../rpc/types.js"
import { freezeClientSpec } from "./freeze.js"

/** Shape an RPC binding must satisfy for `rpcBoundary` (no reserved `call` / `then` / `client` shadowing). */
export type RpcBoundaryBinding = HeraRpcClientBinding & {
  readonly client?: never
}

/** Typed Effect RPC client carrying its frozen Pragma v1 `ClientSpec` on `.client`. */
export type RpcBoundaryClient<
  D extends ClientSpec<DoorSrn | SvcSrn>,
  T extends object,
> = HeraRpcClient<T> & {
  readonly client: D
}

/**
 * Wraps `Hera.rpcClient` with a Pragma v1 `defineClient` boundary spec (`to`, `guards`, `pin`,
 * typed RPC method surface).
 */
export function rpcBoundary<
  const D extends ClientSpec<DoorSrn | SvcSrn>,
  T extends object & RpcBoundaryBinding,
>(
  spec: D,
  getBinding: T | (() => T),
  options?: HeraRpcClientOptions
): RpcBoundaryClient<D, T> {
  const frozenSpec = freezeClientSpec(spec)
  const service = options?.service ?? serviceSlugFromSrn(frozenSpec.to)
  const inner = rpcClient<T>(getBinding, {
    ...options,
    service,
  })

  return new Proxy({} as RpcBoundaryClient<D, T>, {
    get(_target, prop) {
      if (prop === "client") {
        return frozenSpec
      }
      if (prop === "then") {
        return undefined
      }
      return Reflect.get(inner, prop)
    },
  })
}
