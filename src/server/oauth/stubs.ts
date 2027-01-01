/** The one place these objects are named. Each is pinned to the jurisdiction the consumer gives. */
import type { HeraDoJurisdiction } from "../durable-object/types.js"
import { withJurisdiction } from "../durable-object/naming.js"
import { rpcClient } from "../rpc/client.js"
import type { HeraRpcClient } from "../rpc/types.js"
import { ClientAccessCodes } from "./codes.js"

export interface HeraPinnedNamespace {
  // A consumer's class is its own type, and a stub of it is read through `Methods`.
  readonly namespace: DurableObjectNamespace<any>
  /** Where the objects live for good. An object named in another jurisdiction is another object. */
  readonly jurisdiction: HeraDoJurisdiction
  /** The Worker's env, for local workerd's `HERA_LOCAL_WORKERD` fallback. */
  readonly env?: object | undefined
}

/**
 * A client that tries once and keeps `ClientAccessCodes`. Throws `RangeError` for an unset jurisdiction,
 * which would otherwise name the object outside all of them.
 */
export function pinnedClient<Methods extends object>(objects: HeraPinnedNamespace, name: string): HeraRpcClient<Methods> {
  if (typeof objects.jurisdiction !== "string" || objects.jurisdiction === "") {
    throw new RangeError("ClientRegistry, OAuthGrants: the jurisdiction must be set")
  }
  const pinned = withJurisdiction(objects.namespace, {
    jurisdiction: objects.jurisdiction,
    env: objects.env as Record<string, unknown> | undefined,
  })
  const stub = (pinned as unknown as { readonly getByName: (name: string) => Methods }).getByName(name)
  return rpcClient(stub, { service: "client_access", codes: [ClientAccessCodes] }) as HeraRpcClient<Methods>
}
