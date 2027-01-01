/** Reading an app, and the writes of its lifecycle. Each runs inside the caller's transaction. */
import * as Schema from "effect/Schema"
import { HeraError } from "../../../core/errors/index.js"
import { HeraSchema } from "../../../core/schema/index.js"
import type { HeraJobScheduler } from "../../durable-object/jobs/types.js"
import { SyncTx } from "../../durable-object/sql/sync-tx.js"
import type { HeraKeyedSyncTx } from "../../durable-object/types.js"
import { ClientAccessCodes } from "../codes.js"
import { APPS, type HeraClientStatus, type HeraLiveClientStatus } from "./lifecycle.js"
import type { HeraClientNoticeKind } from "./options.js"

export type Tx = HeraKeyedSyncTx<string>

/** What a write that owes a job needs beside its transaction. */
export interface Owing {
  readonly now: number
  readonly jobs: HeraJobScheduler<string>
}
export interface Scene<Details> extends Owing {
  readonly details: DetailsCodec<Details>
}
export interface DetailsCodec<Details> {
  readonly read: (stored: string) => Details
  readonly write: (details: Details) => string
}
export const detailsCodec = <Details>(schema: Schema.Codec<Details, any>): DetailsCodec<Details> => {
  const Stored = Schema.fromJsonString(schema)
  return {
    read: HeraSchema.decodeSync(Stored) as (stored: string) => Details,
    write: HeraSchema.encodeSync(Stored) as (details: Details) => string,
  }
}

/** An app that is not retired. */
export interface LiveApp<Details> {
  readonly status: HeraLiveClientStatus
  readonly owner: string
  readonly details: Details
  readonly createdAt: number
}
interface AppRow {
  readonly status: HeraClientStatus
  readonly owner_user_id: string | null
  readonly details_json: string | null
  readonly created_at: number | null
}

/** The app with its details as they are stored. What ends an app reads no more, so details that no longer decode cannot keep it. */
const heldIn = (tx: Tx) =>
  SyncTx.map(
    tx.query<AppRow>("SELECT status, owner_user_id, details_json, created_at FROM app WHERE id = 1"),
    ([row]): LiveApp<string> | "retired" | null => {
      if (row === undefined) return null
      if (row.status === "deleted_retired" || row.owner_user_id === null || row.details_json === null) return "retired"
      return { status: row.status, owner: row.owner_user_id, details: row.details_json, createdAt: row.created_at ?? 0 }
    }
  )

export const appIn = <Details>(tx: Tx, codec: DetailsCodec<Details>) =>
  SyncTx.map(heldIn(tx), (app): LiveApp<Details> | "retired" | null =>
    app === null || app === "retired" ? app : { ...app, details: codec.read(app.details) }
  )

/** The details as they are kept, or a refusal of what would not read back: JSON writes `Infinity` as `null`. */
const kept = <Details>(codec: DetailsCodec<Details>, details: Details) =>
  SyncTx.gen(function* () {
    try {
      const stored = codec.write(details)
      codec.read(stored)
      return stored
    } catch {
      return yield* HeraError.badRequest("These details cannot be stored", { code: "invalid_rpc_input" })
    }
  })

/** The app, or a refusal that does not say whether it is someone else's. */
export const ownApp = <Details>(tx: Tx, codec: DetailsCodec<Details>, owner: string) =>
  SyncTx.gen(function* () {
    const app = yield* appIn(tx, codec)
    if (app === null || app === "retired" || app.owner !== owner) return yield* ClientAccessCodes.make("app_not_found")
    return app
  })

/** Owes the contact a notice of this kind, in place of the last. */
export const owe = (tx: Tx, { jobs, now }: Owing, kind: HeraClientNoticeKind) =>
  SyncTx.gen(function* () {
    yield* tx.exec("INSERT OR REPLACE INTO notices (kind, owed_at, sent) VALUES (?, ?, 0)", [kind, now])
    yield* jobs.schedule("notify", now)
  })

export const register = <Details>(tx: Tx, scene: Scene<Details>, owner: string, details: Details) =>
  SyncTx.gen(function* () {
    if ((yield* heldIn(tx)) !== null) return yield* ClientAccessCodes.make("client_id_taken")
    yield* APPS.insert(tx, {
      id: 1,
      status: "pending_contact",
      owner_user_id: owner,
      details_json: yield* kept(scene.details, details),
      created_at: scene.now,
    })
    return { status: "pending_contact", owner, details, createdAt: scene.now } satisfies LiveApp<Details>
  })

/** Replaces the details. A moved contact ends its code and has to be confirmed before the app works again. */
export const update = <Details>(
  tx: Tx,
  scene: Scene<Details>,
  owner: string,
  details: Details,
  rules: { readonly contactOf: (details: Details) => string; readonly mayReplace: (before: Details, after: Details) => boolean }
) =>
  SyncTx.gen(function* () {
    const app = yield* ownApp(tx, scene.details, owner)
    if (app.status === "suspended") return yield* ClientAccessCodes.make("client_suspended")
    if (!rules.mayReplace(app.details, details)) return yield* ClientAccessCodes.make("details_fixed")
    yield* tx.exec("UPDATE app SET details_json = ? WHERE id = 1", [yield* kept(scene.details, details)])
    const moved = rules.contactOf(app.details) !== rules.contactOf(details)
    if (moved) {
      yield* tx.exec("DELETE FROM contact_code")
      yield* APPS.transition(tx, 1, { from: ["active"], to: "pending_contact", set: { contact_verified_at: null } })
    }
    yield* scene.jobs.schedule("settle", scene.now)
    return { ...app, details, status: moved ? "pending_contact" : app.status } satisfies LiveApp<Details>
  })

/** Erases an app that is not retired, and keeps its id for good. */
export const erase = (tx: Tx, { jobs, now }: Owing) =>
  SyncTx.gen(function* () {
    for (const table of ["contact_code", "code_sends", "quota", "notices"]) yield* tx.exec(`DELETE FROM ${table}`)
    yield* APPS.transition(tx, 1, {
      from: ["pending_contact", "active", "suspended"],
      to: "deleted_retired",
      set: { owner_user_id: null, details_json: null, contact_verified_at: null, created_at: null },
    })
    yield* jobs.schedule("settle", now)
    yield* jobs.schedule("endGrants", now)
  })

/** Answers whether an app ended by this call. `evenUnknown` holds the id of one that has not arrived. */
export const retire = (tx: Tx, scene: Owing, owner: string, evenUnknown: boolean) =>
  SyncTx.gen(function* () {
    if (evenUnknown) {
      if ((yield* APPS.tombstone(tx, { id: 1, status: "deleted_retired" })).inserted) return false
    }
    const app = yield* heldIn(tx)
    if (app === "retired" && evenUnknown) return false
    if (app === null || app === "retired" || app.owner !== owner) return yield* ClientAccessCodes.make("app_not_found")
    yield* erase(tx, scene)
    return true
  })

/** Stops an active app, or lets a suspended one work again. Repeating it changes nothing. */
export const operate = <Details>(tx: Tx, scene: Scene<Details>, to: "active" | "suspended") =>
  SyncTx.gen(function* () {
    const app = yield* appIn(tx, scene.details)
    if (app === null || app === "retired") return yield* ClientAccessCodes.make("invalid_client")
    if (app.status === to) return { app, changed: false }
    const { matched } =
      to === "suspended"
        ? yield* APPS.transition(tx, 1, { from: ["active"], to: "suspended" })
        : yield* APPS.transition(tx, 1, { from: ["suspended"], to: "active" })
    if (!matched) return yield* ClientAccessCodes.make("app_not_active")
    yield* scene.jobs.schedule("settle", scene.now)
    if (to === "suspended") yield* owe(tx, scene, "suspended")
    return { app: { ...app, status: to } satisfies LiveApp<Details>, changed: true }
  })

/** Erases the app whoever owns it, and answers whose it was, or null when it was retired before. */
export const purge = (tx: Tx, scene: Owing) =>
  SyncTx.gen(function* () {
    const app = yield* heldIn(tx)
    if (app === null) return yield* ClientAccessCodes.make("invalid_client")
    if (app === "retired") return null
    yield* erase(tx, scene)
    return app.owner
  })
