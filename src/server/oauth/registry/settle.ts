/**
 * What a registry object owes others, each from a job that the change scheduled in its own transaction.
 * Every step can be repeated, and a run that fails part way is run again.
 */
import * as Effect from "effect/Effect"
import * as Result from "effect/Result"
import { sha256Hex } from "../../../core/crypto/index.js"
import { fn } from "../../../core/fn/index.js"
import type { HeraLogger } from "../../../core/logger/index.js"
import type { HeraKeyedSqlClient } from "../../durable-object/types.js"
import type { AppOrigin } from "../../edge/app-origin.js"
import type { HeraUserGrantMethods } from "../grants/index.js"
import { pinnedClient } from "../stubs.js"
import type { HeraOriginMethods } from "./index.js"
import type { HeraClientNotice, HeraClientNoticeKind, HeraClientObjects } from "./options.js"
import { appIn, type DetailsCodec } from "./rows.js"

/** The people whose grants one run ends. */
const HOLDERS_PER_RUN = 50
/** How long a holder whose object failed waits, while the others are told. */
const HOLDER_RETRY_MS = 60_000
const HOUR_MS = 3_600_000
/** A notice that has not got through by then is given up. */
const NOTICE_KEPT_MS = 24 * HOUR_MS

type Db = HeraKeyedSqlClient<string>

export const originObject = (objects: HeraClientObjects, env: object, origin: AppOrigin) =>
  Effect.map(
    Effect.promise(() => sha256Hex(origin)),
    (name) => pinnedClient<HeraOriginMethods>({ namespace: objects.registry, jurisdiction: objects.jurisdiction, env }, `origin:${name}`)
  )

/**
 * An origin is written down here before its object is told, so one that was told is always known. One that
 * fails does not hold up the rest: the run goes through them all, and then fails.
 */
export const settleOrigins = fn("ClientRegistry.settle")(function* (
  db: Db,
  clientId: string,
  wanted: ReadonlyArray<AppOrigin>,
  objects: HeraClientObjects,
  env: object
) {
  const told = yield* db.query<{ origin: AppOrigin; told: number }>("SELECT origin, told FROM listed_origins")
  const failures: unknown[] = []
  for (const origin of wanted) {
    if (told.some((row) => row.origin === origin && row.told === 1)) continue
    yield* db.exec("INSERT OR IGNORE INTO listed_origins (origin, told) VALUES (?, 0)", [origin])
    const listed = yield* Effect.result((yield* originObject(objects, env, origin)).list({ clientId }))
    if (Result.isFailure(listed)) failures.push(listed.failure)
    else yield* db.exec("UPDATE listed_origins SET told = 1 WHERE origin = ?", [origin])
  }
  for (const { origin } of told) {
    if (wanted.includes(origin)) continue
    // From here on it may have been struck off, heard or not. An app that is reinstated lists it again.
    yield* db.exec("UPDATE listed_origins SET told = 0 WHERE origin = ?", [origin])
    const unlisted = yield* Effect.result((yield* originObject(objects, env, origin)).unlist({ clientId }))
    if (Result.isFailure(unlisted)) failures.push(unlisted.failure)
    else yield* db.exec("DELETE FROM listed_origins WHERE origin = ?", [origin])
  }
  return failures.length > 0 ? yield* Effect.fail(failures[0]) : null
})

/**
 * Ends the grants of a retired app, some holders at a time. Each is put off before their object is asked and
 * struck off once it answered, so one that fails, or stops this run, comes up again behind all the others.
 */
export const endGrants = fn("ClientRegistry.endGrants")(function* (
  db: Db,
  clientId: string,
  now: number,
  objects: HeraClientObjects,
  env: object,
  logger: HeraLogger
) {
  const holders = yield* db.query<{ user_id: string }>(
    "SELECT user_id FROM grant_holders WHERE next_try_at <= ? ORDER BY next_try_at LIMIT ?",
    [now, HOLDERS_PER_RUN]
  )
  const pinned = { namespace: objects.grants, jurisdiction: objects.jurisdiction, env }
  let failed = 0
  for (const { user_id } of holders) {
    yield* db.exec("UPDATE grant_holders SET next_try_at = ? WHERE user_id = ?", [now + HOLDER_RETRY_MS, user_id])
    const told = yield* Effect.result(
      pinnedClient<HeraUserGrantMethods<string>>(pinned, `user:${user_id}`).retireClient({ clientId })
    )
    if (Result.isFailure(told)) failed += 1
    else yield* db.exec("DELETE FROM grant_holders WHERE user_id = ?", [user_id])
  }
  if (failed > 0) yield* logger.error("oauth.retire_failed", { client_id: clientId, holders: failed })
  const [next] = yield* db.query<{ at: number | null }>("SELECT MIN(next_try_at) AS at FROM grant_holders")
  return next === undefined || next.at === null ? null : Math.max(next.at, now)
})

/** Sends what the contact is owed. A suspension that has ended by then is not told. */
export const sendNotices = fn("ClientRegistry.notify")(function* <Details>(
  db: Db,
  clientId: string,
  now: number,
  codec: DetailsCodec<Details>,
  send: (notice: HeraClientNotice<Details>) => Effect.Effect<void, unknown>,
  logger: HeraLogger
) {
  const app = yield* db.transactSync((tx) => appIn(tx, codec))
  if (app === null || app === "retired") return null
  const owed = yield* db.query<{ kind: HeraClientNoticeKind; owed_at: number }>("SELECT kind, owed_at FROM notices WHERE sent = 0")
  let again: number | null = null
  for (const { kind, owed_at } of owed) {
    const due = owed_at > now - NOTICE_KEPT_MS && (kind !== "suspended" || app.status === "suspended")
    const sent = !due || (yield* Effect.isSuccess(Effect.suspend(() => send({ kind, clientId, details: app.details }))))
    if (sent) {
      // A newer notice of the kind keeps its own row.
      yield* db.exec("UPDATE notices SET sent = 1 WHERE kind = ? AND owed_at = ?", [kind, owed_at])
    } else {
      yield* logger.error("oauth.notice_failed", { client_id: clientId, notice: kind })
      again = now + HOUR_MS
    }
  }
  return again
})
