import { RequestId } from "../schema/brand/ids.js"
import { mintPrefixed } from "../schema/brand/ulid.js"

/**
 * A fresh `req_<ULID>` for a request that arrived with none. Every boundary that has no
 * caller-supplied id mints one, so no two requests share a correlation id (a shared constant made
 * every request in a Worker log look like one).
 */
export function mintRequestId(nowMs: number = Date.now()): RequestId {
  return RequestId.make(mintPrefixed("req", nowMs))
}
