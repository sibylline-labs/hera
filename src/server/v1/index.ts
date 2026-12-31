import { defineClient, defineDoor, defineTransition } from "../../core/v1/descriptors.js"
import { defineEnvelope } from "../../core/v1/envelope.js"
import { defineObject } from "../../core/v1/object.js"
import { bffClient } from "./bff-client.js"
import { doorRouter } from "./door-router.js"
import { queueClient } from "./queue-client.js"
import { queueDoor } from "./queue-door.js"
import { rpcBoundary } from "./rpc-boundary.js"
import { verifier } from "./verifier.js"

export * from "../../core/v1/index.js"
export * from "./verifier.js"
export * from "./door-router.js"
export * from "./queue-door.js"
export * from "./bff-response.js"
export * from "./bff-headers.js"
export {
  bffClient,
  type BffClient,
  type BffClientSpec,
  type BffFetcher,
  type BffMethodMap,
  type BffReservedMethodName,
  type BffSend,
  type LockedBffSend,
  type OpenBffSend,
} from "./bff-client.js"
export * from "./rpc-boundary.js"
export * from "./queue-client.js"

/**
 * Unified Hera v1 boundary namespace for Pragma 1.0.
 *
 * Four encapsulated primitives:
 *  1. Objects & Wire Envelopes: `defineObject`, `defineEnvelope`
 *  2. Transitions & Verifiers: `defineTransition`, `verifier`
 *  3. Inbound Doors: `defineDoor`, `doorRouter`, `queueDoor`
 *  4. Outbound Clients: `defineClient`, `bffClient`, `rpcBoundary`, `queueClient`
 *
 * For zero-runtime-overhead browser/Worker bundles, prefer named imports of descriptor primitives
 * (`defineObject`, `defineEnvelope`, `defineTransition`, `defineDoor`, `defineClient`) or the
 * pure subpath `@sibylline-labs/hera/v1/descriptors`.
 */
export const HeraV1 = {
  defineObject,
  defineEnvelope,
  defineTransition,
  verifier,
  defineDoor,
  doorRouter,
  queueDoor,
  defineClient,
  bffClient,
  rpcBoundary,
  queueClient,
} as const
