import * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"
import { fn } from "../../../core/fn/index.js"
import { AppOrigin } from "../../edge/app-origin.js"
import { pinnedClient } from "../stubs.js"
import type { HeraClientMethods } from "./index.js"
import type { HeraClientStatus } from "./lifecycle.js"
import type { HeraClientObjects } from "./options.js"
import { originObject } from "./settle.js"

/** What a gateway needs to know of an app to serve it, and no more. */
export interface HeraClientStanding {
  readonly clientId: string
  readonly status: HeraClientStatus
  /** The origins it registered. They count only while it is `active`. */
  readonly origins: ReadonlyArray<AppOrigin>
}

/**
 * Whether an active app registered this exact origin. The origin's own list can be a moment old, so each
 * app on it is asked, until one says yes. Give it to `exactOriginCors` behind a `HeraCache`.
 */
export const originStanding = fn("ClientRegistry.originStanding")(function* (objects: HeraClientObjects, env: object, origin: string) {
  if (!Schema.is(AppOrigin)(origin)) return false
  const held = yield* originObject(objects, env, origin)
  const pinned = { namespace: objects.registry, jurisdiction: objects.jurisdiction, env }
  for (const clientId of yield* held.listed({})) {
    const app = yield* pinnedClient<HeraClientMethods<unknown, string, unknown>>(pinned, `client:${clientId}`).standing({})
    if (app?.status === "active" && app.origins.includes(origin)) return true
  }
  return false
})
