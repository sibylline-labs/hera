/** What an app has used of its day, which starts at midnight UTC. */
import { HeraError } from "../../../core/errors/index.js"
import { SyncTx } from "../../durable-object/sql/sync-tx.js"
import { ClientAccessCodes } from "../codes.js"
import { appIn, owe, type Scene, type Tx } from "./rows.js"

const DAY_MS = 86_400_000
/** The share of a day at which the contact is warned. */
const WARN_AT = 0.8

/** How near an app is to its day's most. `warning` starts at 80%. */
export type HeraQuotaBucket = "ok" | "warning" | "exhausted"

/**
 * The day's count with this call in it, in the transaction that finds the app active. A call over the
 * quota is not written down, so the count comes back one over. `warned` is true once in 24 hours.
 */
export const countCall = <Details>(tx: Tx, scene: Scene<Details>, kind: string, most: number) =>
  SyncTx.gen(function* () {
    const { now } = scene
    const day = Math.floor(now / DAY_MS)
    const app = yield* appIn(tx, scene.details)
    if (app === null || app === "retired") return yield* ClientAccessCodes.make("invalid_client")
    if (app.status !== "active") {
      return yield* ClientAccessCodes.make(app.status === "suspended" ? "client_suspended" : "contact_unverified")
    }
    const [held] = yield* tx.query<{ day: number; used: number }>("SELECT day, used FROM quota WHERE kind = ?", [kind])
    const used = (held?.day === day ? held.used : 0) + 1
    if (used > most) return { used, warned: false }
    yield* tx.exec("INSERT OR REPLACE INTO quota (kind, day, used) VALUES (?, ?, ?)", [kind, day, used])
    if (used < most * WARN_AT) return { used, warned: false }
    const recent = yield* tx.query("SELECT 1 FROM notices WHERE kind = 'quota' AND owed_at > ?", [now - DAY_MS])
    if (recent.length > 0) return { used, warned: false }
    yield* owe(tx, scene, "quota")
    return { used, warned: true }
  })

export const bucketOf = (used: number, most: number): HeraQuotaBucket =>
  used >= most ? "exhausted" : used >= most * WARN_AT ? "warning" : "ok"

/** The refusal of a call over the quota, with the seconds until the next day. */
export const dayUsedUp = (now: number): HeraError =>
  HeraError.rateLimited("This app has used all of its day", { retryAfter: Math.ceil((DAY_MS - (now % DAY_MS)) / 1000) })
