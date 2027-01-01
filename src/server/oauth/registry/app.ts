/** What a registry object does, apart from the RPC that asks it (`object.ts`). */
import * as Effect from "effect/Effect"
import type { HeraError } from "../../../core/errors/index.js"
import type { HeraLogger } from "../../../core/logger/index.js"
import type { HeraJobScheduler } from "../../durable-object/jobs/types.js"
import { SyncTx } from "../../durable-object/sql/sync-tx.js"
import type { HeraKeyedSqlClient, SyncEffect } from "../../durable-object/types.js"
import { idOf } from "../answer.js"
import { ClientAccessCodes } from "../codes.js"
import { drawCode, guess, hashCode, keepCode, withdrawCode } from "./contact.js"
import type { HeraLiveClientStatus } from "./lifecycle.js"
import { assertLimits, type HeraClientRegistryOptions } from "./options.js"
import { bucketOf, countCall, dayUsedUp } from "./quota.js"
import * as Rows from "./rows.js"
import { endGrants, sendNotices, settleOrigins } from "./settle.js"
import type { HeraClientStanding } from "./standing.js"

/** The apps an origin offers to be asked about. All but a moment's leavings are active. */
const APPS_LISTED = 10
const CODES_PER_HOUR = 10

/** An app as its owner sees it. */
export interface HeraOwnedClient<Details> {
  readonly clientId: string
  readonly status: HeraLiveClientStatus
  readonly createdAt: string
  readonly details: Details
}

/** The parts of the Durable Object this works on. */
export interface RegistryHost<Env> {
  readonly key: string
  readonly env: Env
  readonly db: HeraKeyedSqlClient<string>
  readonly jobs: HeraJobScheduler<string>
  readonly logger: HeraLogger
  readonly now: () => number
}

type Event = "registered" | "activated" | "suspended" | "reinstated" | "retired" | "quota_warned" | "quota_exhausted"

export class RegistryApp<Env, Details, Quota extends string> {
  readonly #host: RegistryHost<Env>
  readonly #options: HeraClientRegistryOptions<Env, Details, Quota, any>
  readonly #codec: Rows.DetailsCodec<Details>
  readonly #codesPerHour: number
  readonly #id: string

  constructor(host: RegistryHost<Env>, options: HeraClientRegistryOptions<Env, Details, Quota, any>) {
    this.#host = host
    this.#options = options
    this.#codec = Rows.detailsCodec(options.details)
    this.#codesPerHour = options.codesPerHour ?? CODES_PER_HOUR
    this.#id = idOf(host.key)
    assertLimits(options.quotas, this.#codesPerHour)
  }

  register(owner: string, details: Details) {
    return this.#host.db.transactSync((tx) => Rows.register(tx, this.#scene(), owner, details)).pipe(
      Effect.tap(() => this.#told("registered")),
      Effect.map((app) => this.#shown(app))
    )
  }

  read(owner: string) {
    return Effect.map(this.#app(), (app) => (app === null || app === "retired" || app.owner !== owner ? null : this.#shown(app)))
  }

  update(owner: string, details: Details) {
    const { contactOf, mayReplace = () => true } = this.#options
    const written = this.#registered((tx) => Rows.update(tx, this.#scene(), owner, details, { contactOf, mayReplace }))
    return Effect.map(written, (app) => this.#shown(app))
  }

  issueCode(owner: string) {
    const { otpKey, contactOf } = this.#options
    const issued = { id: crypto.randomUUID(), code: drawCode() }
    return Effect.flatMap(hashCode(otpKey(this.#host.env), this.#host.key, issued.code), (codeHash) => {
      const input = { owner, id: issued.id, codeHash, codesPerHour: this.#codesPerHour }
      return Effect.map(
        this.#registered((tx) => keepCode(tx, this.#scene(), input)),
        ({ details }) => ({ ...issued, to: contactOf(details) })
      )
    })
  }

  withdrawCode(id: string) {
    return this.#registered((tx) => withdrawCode(tx, id))
  }

  redeemCode(owner: string, code: string) {
    return Effect.flatMap(hashCode(this.#options.otpKey(this.#host.env), this.#host.key, code), (codeHash) =>
      Effect.flatMap(this.#registered((tx) => guess(tx, this.#scene(), owner, codeHash)), (outcome) => {
        if (typeof outcome === "object") return Effect.as(this.#told("activated"), this.#shown(outcome))
        const locked = outcome === "locked" ? this.#host.logger.warn("oauth.code_locked", { client_id: this.#id }) : Effect.void
        return Effect.andThen(locked, Effect.fail(ClientAccessCodes.make("contact_refused")))
      })
    )
  }

  retire(owner: string, evenUnknown: boolean) {
    const write = (tx: Rows.Tx) => Rows.retire(tx, this.#scene(), owner, evenUnknown)
    return (evenUnknown ? this.#host.db.transactSync(write) : this.#registered(write)).pipe(
      Effect.tap((ended) => (ended ? this.#told("retired") : Effect.void)),
      Effect.as({ retired: true as const })
    )
  }

  purge() {
    return this.#registered((tx) => Rows.purge(tx, this.#scene()), "invalid_client").pipe(
      Effect.tap((owner) => (owner === null ? Effect.void : this.#told("retired"))),
      Effect.map((owner) => ({ owner, standing: this.#standingOf("retired") }))
    )
  }

  operate(to: "active" | "suspended") {
    return this.#registered((tx) => Rows.operate(tx, this.#scene(), to), "invalid_client").pipe(
      Effect.tap(({ changed }) => (changed ? this.#told(to === "suspended" ? "suspended" : "reinstated") : Effect.void)),
      Effect.map(({ app }) => this.#standingOf(app))
    )
  }

  standing() {
    return Effect.map(this.#app(), (app) => (app === null ? null : this.#standingOf(app)))
  }

  credentials() {
    return Effect.map(this.#app(), (app) =>
      app === null || app === "retired" ? null : { status: app.status, details: app.details }
    )
  }

  addHolder(holder: string) {
    const codec = this.#codec
    return this.#registered((tx) =>
      SyncTx.gen(function* () {
        const app = yield* Rows.appIn(tx, codec)
        if (app === null || app === "retired" || app.status !== "active") return yield* ClientAccessCodes.make("app_not_active")
        yield* tx.exec("INSERT OR IGNORE INTO grant_holders (user_id) VALUES (?)", [holder])
        return { added: true as const }
      })
    )
  }

  spend(kind: Quota) {
    const most = this.#options.quotas[kind]
    const now = this.#host.now()
    return Effect.flatMap(this.#registered((tx) => countCall(tx, this.#scene(), kind, most), "invalid_client"), ({ used, warned }) =>
      Effect.all([
        warned ? this.#told("quota_warned", { quota: kind }) : Effect.void,
        used === most ? this.#told("quota_exhausted", { quota: kind }) : Effect.void,
      ]).pipe(Effect.andThen(used > most ? Effect.fail(dayUsedUp(now)) : Effect.succeed({ bucket: bucketOf(used, most) })))
    )
  }

  listed() {
    const { db } = this.#host
    if (!db.isInitialized()) return Effect.succeed<ReadonlyArray<string>>([])
    return Effect.map(db.query<{ client_id: string }>("SELECT client_id FROM origin_apps LIMIT ?", [APPS_LISTED]), (rows) =>
      rows.map((row) => row.client_id)
    )
  }

  list(clientId: string) {
    const write = this.#host.db.exec("INSERT OR IGNORE INTO origin_apps (client_id) VALUES (?)", [clientId])
    return Effect.as(write, { listed: true as const })
  }

  unlist(clientId: string) {
    return Effect.as(this.#host.db.exec("DELETE FROM origin_apps WHERE client_id = ?", [clientId]), { listed: false as const })
  }

  // ── jobs ───────────────────────────────────────────────────────────────────────────────────────

  settle() {
    const { db, env } = this.#host
    return Effect.flatMap(this.#app(), (app) => {
      const wanted = app !== null && app !== "retired" && app.status === "active" ? this.#options.originsOf(app.details) : []
      return settleOrigins(db, this.#id, wanted, this.#options.objects(env), env as object)
    })
  }

  endGrants(now: number) {
    const { db, env, logger } = this.#host
    return endGrants(db, this.#id, now, this.#options.objects(env), env as object, logger)
  }

  notify(now: number) {
    const { db, env, logger } = this.#host
    return sendNotices(db, this.#id, now, this.#codec, (notice) => this.#options.sendNotice(notice, env), logger)
  }

  // ───────────────────────────────────────────────────────────────────────────────────────────────

  #scene(): Rows.Scene<Details> {
    return { now: this.#host.now(), jobs: this.#host.jobs, details: this.#codec }
  }

  /** `write`, or the answer for an app nobody registered. An object that was only asked stores nothing. */
  #registered<A, E>(write: (tx: Rows.Tx) => SyncEffect<A, E>, unknown: "app_not_found" | "invalid_client" = "app_not_found") {
    const { db } = this.#host
    return Effect.suspend((): Effect.Effect<A, E | HeraError | RollbackOf<typeof db>> =>
      db.isInitialized() ? db.transactSync(write) : Effect.fail(ClientAccessCodes.make(unknown))
    )
  }

  #app(): Effect.Effect<Rows.LiveApp<Details> | "retired" | null, unknown> {
    const { db } = this.#host
    return Effect.suspend((): Effect.Effect<Rows.LiveApp<Details> | "retired" | null, unknown> =>
      db.isInitialized() ? db.transactSync((tx) => Rows.appIn(tx, this.#codec)) : Effect.succeed(null)
    )
  }

  #shown({ status, details, createdAt }: Rows.LiveApp<Details>): HeraOwnedClient<Details> {
    return { clientId: this.#id, status, createdAt: new Date(createdAt).toISOString(), details }
  }

  #standingOf(app: Rows.LiveApp<Details> | "retired"): HeraClientStanding {
    return app === "retired"
      ? { clientId: this.#id, status: "deleted_retired", origins: [] }
      : { clientId: this.#id, status: app.status, origins: this.#options.originsOf(app.details) }
  }

  #told(event: Event, fields: { readonly quota?: string } = {}) {
    return this.#host.logger.info(`client.${event}@1`, { client_id: this.#id, ...fields })
  }
}

type RollbackOf<Db extends HeraKeyedSqlClient<string>> = Effect.Error<ReturnType<Db["transactSync"]>>
