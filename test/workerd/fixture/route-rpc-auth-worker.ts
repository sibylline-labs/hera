import { WorkerEntrypoint } from "cloudflare:workers"
import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import type { HeraTenantCtxShape } from "../../../src/core/context/index.js"
import { OrgId, RequestId } from "../../../src/core/schema/index.js"
import { authedRoute, router } from "../../../src/server/routes/index.js"

interface Env {
  readonly AUTH: { resolve(credential: string | null): Promise<HeraTenantCtxShape | null> }
}

/** The auth service: a tenant for `good`, no tenant for anything else, a throw for `boom`. */
export class Auth extends WorkerEntrypoint {
  resolve(credential: string | null) {
    if (credential === "boom") throw new Error("auth store down")
    if (credential !== "good") return null
    return {
      requestId: RequestId.make("req_01ARZ3NDEKTSV4RRFFQ69G5FAV"),
      orgId: OrgId.make("org_01ARZ3NDEKTSV4RRFFQ69G5FAV"),
      actorId: { ...Option.none() },
      service: "auth",
      scopes: ["yaks:read"],
    }
  }
}

const credential = (request: Request) => request.headers.get("x-credential")

// `/direct` answers the RPC promise itself; `/async` adopts it into a native one.
const api = (env: Env) =>
  router([
    authedRoute({
      method: "GET",
      path: "/direct",
      scopes: ["yaks:read"],
      resolveAuth: (request) => env.AUTH.resolve(credential(request)),
      handler: ({ orgId }) => Effect.succeed({ orgId }),
    }),
    authedRoute({
      method: "GET",
      path: "/async",
      scopes: ["yaks:read"],
      resolveAuth: async (request) => env.AUTH.resolve(credential(request)),
      handler: ({ orgId }) => Effect.succeed({ orgId }),
    }),
  ])

export default {
  fetch: (request: Request, env: Env) => api(env)(request),
}
