import { describe, expect, it } from "vitest"
import { HeraError } from "../src/index"
import { summarizeRedactedReason } from "../src/server/durable-object/sql/storage-adapter"
import { extractSafeDefectName } from "../src/server/routes/defect"
import { serializeSuccessResponse } from "../src/server/routes/response"
import { rpcClient } from "../src/server/rpc/client"
import { callerHints, resolveRpcInvocationContexts } from "../src/server/rpc/invoke-meta"
import { SAMPLE_IDS } from "../src/testing/index"
import * as Effect from "effect/Effect"

/** A record whose `name` answers `value` to the first read and an object to every later one. */
function flips(name: string, value: unknown, rest: object = {}): Record<string, unknown> {
  let reads = 0
  return Object.defineProperty({ ...rest }, name, {
    enumerable: true,
    get: () => (reads++ === 0 ? value : { swapped: true }),
  }) as Record<string, unknown>
}

const { orgId, requestId } = SAMPLE_IDS
const contexts = (input: unknown, meta?: object) => resolveRpcInvocationContexts(input, meta, "relay", undefined)
const refusal = (wire: unknown) =>
  Effect.runPromise(Effect.flip(rpcClient({ ask: async () => wire }, { service: "relay" }).call("ask"))) as Promise<HeraError>

describe("a member that is checked, then used", () => {
  // admits: algorithmic: the value used must be the value checked; a getter that changes its answer put a
  // record in a log line's defect name and an unchecked org id in a tenant context, and no type shows a getter.
  it.each<[string, () => unknown, unknown]>([
    ["a defect's _tag", () => extractSafeDefectName(flips("_tag", "Boom")), "Boom"],
    ["a SQL error's message", () => summarizeRedactedReason(flips("message", "disk full")), "disk full"],
    ["the orgId of an RPC input", () => contexts(flips("orgId", orgId)).tenantCtx?.orgId, orgId],
    ["the orgId of an invoke meta", () => contexts({}, flips("orgId", orgId)).tenantCtx?.orgId, orgId],
    ["the requestId of an invoke meta", () => contexts({}, flips("requestId", requestId)).requestId, requestId],
    ["a caller hint", () => callerHints(flips("orgId", orgId)).orgId, orgId],
    ["a success value's request_id", async () => {
      const response = serializeSuccessResponse(flips("request_id", "own"), 200, requestId)
      return ((await response.json()) as { request_id: unknown }).request_id
    }, "own"],
    ["a failure reply's code", async () => (await refusal(flips("code", "not_found", { ok: false, status: 404 }))).code, "not_found"],
    ["a failure reply's retryAfter", async () =>
      (await refusal(flips("retryAfter", 5, { ok: false, status: 429, code: "rate_limited" }))).retryAfter, 5],
  ])("reads %s once", async (_name, read, expected) => {
    expect(await read()).toEqual(expected)
  })
})
