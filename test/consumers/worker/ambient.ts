// HeraAmbient as a consumer Worker sees it: every `@ts-expect-error` below is a call that would
// skip the trust boundary or the transaction.
import { HeraAmbient, type HeraAmbientTrust } from "@sibylline-labs/hera/ambient"
import type { HeraKeyedSqlClient, HeraSqlClient } from "@sibylline-labs/hera/durable-object"

const WINDOW = HeraAmbient.burstWindow()
const PERMIT = HeraAmbient.permit({ tablePrefix: "speech" })

declare const tenantDb: HeraSqlClient
declare const keyedDb: HeraKeyedSqlClient<"estate">
declare const trust: HeraAmbientTrust

export const staged = tenantDb.transactSync((tx) =>
  WINDOW.stage(tx, { eventId: "e1", scope: "c1", message: { payload: "hi" } }, 0)
)
export const reserved = keyedDb.transactSync((tx) =>
  PERMIT.reserve(tx, { scope: "c1", trust, kind: "uninvited" }, 0)
)
export const nextFlush = WINDOW.nextFlushAt(tenantDb)

// @ts-expect-error a write takes the transaction handle, never the client
export const outsideTx = WINDOW.claimDue(tenantDb, 0)

// @ts-expect-error trust is required on every decision
export const noTrust = keyedDb.transactSync((tx) => PERMIT.reserve(tx, { scope: "c1", kind: "uninvited" }, 0))

// @ts-expect-error a proposal carries its work kind and payload
export const bare = keyedDb.transactSync((tx) => PERMIT.reserve(tx, { scope: "c1", trust, kind: "proposal" }, 0))

const SETTINGS = HeraAmbient.params({ humor: { default: 40, description: "How often a reply jokes" } })
export const humor: number = SETTINGS.formatPromptBlock({ humor: 40 }).length
export const set = keyedDb.transactSync((tx) => SETTINGS.set(tx, "org", { key: "humor", value: 50, actor: "a" }, 0))

// @ts-expect-error only a declared key is a setting
export const undeclared = keyedDb.transactSync((tx) => SETTINGS.set(tx, "org", { key: "zeal", value: 50, actor: "a" }, 0))

// @ts-expect-error a scope target carries its trust
export const untrusting = keyedDb.transactSync((tx) => SETTINGS.getAll(tx, { scope: "c1" }))
