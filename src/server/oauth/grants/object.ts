/**
 * What one person has let apps do in their name (`user:<id>`), and which assertions one server app has
 * used (`client:<id>`).
 *
 * Invariants:
 *  - Each method decides and writes in one transaction, so of two uses of one code, refresh token or
 *    assertion, one works.
 *  - A code or refresh token that is used twice was copied, so its grant ends, with every token that
 *    came of it. A use without all that it is tied to is refused first, and ends nothing.
 *  - A grant is live while its row exists. Nothing here knows whether its app may still work: whoever
 *    issues an access token asks the registry.
 *  - Only hashes are stored. An object nobody consented in answers no, and stores nothing.
 *  - A closed account takes no new grant, and a retired client gets none, whichever arrives first.
 */
import * as Effect from "effect/Effect"
import { Base64Url, Hex } from "effect/encoding"
import * as Result from "effect/Result"
import { digestSha256Hex } from "../../../core/crypto/hera-crypto.js"
import { KeyedDurableObject } from "../../durable-object/keyed-do.js"
import { SyncTx } from "../../durable-object/sql/sync-tx.js"
import type { SyncEffect } from "../../durable-object/types.js"
import type { HeraRpcInvokeMeta } from "../../rpc/types.js"
import { answer } from "../answer.js"
import { ClientAccessCodes } from "../codes.js"
import { ID_IN_NAME, keyMatching, Nothing } from "../inputs.js"
import {
  Assertion,
  ByClient,
  ByGrant,
  type HeraRedeemCode,
  type HeraRotateRefresh,
  type HeraSpendAssertion,
  type HeraStoreCode,
  Redeem,
  Rotate,
  scopeCodecs,
} from "./inputs.js"
import { type GrantLifetimes, type HeraOAuthGrantsOptions, resolveLifetimes } from "./options.js"
import { OAUTH_GRANTS_MIGRATIONS } from "./schema.js"
import * as Rows from "./statements.js"

const DAY_MS = 86_400_000
const GRANTS_LISTED = 200
const grantsKey = keyMatching(`(?:user|client):${ID_IN_NAME}`)
/** RFC 7636 section 4.1. */
const VERIFIER = /^[A-Za-z0-9._~-]{43,128}$/u

/** `reused` is a copy being used, which has just ended its grant. */
export type HeraGrantOutcome<Scope extends string> =
  | { readonly outcome: "granted"; readonly grantId: string; readonly scopes: ReadonlyArray<Scope> }
  | { readonly outcome: "refused" | "reused" }

export interface HeraListedGrant<Scope extends string> {
  readonly grantId: string
  readonly clientId: string
  readonly scopes: ReadonlyArray<Scope>
  readonly createdAt: string
}

const REFUSED = { outcome: "refused" } as const
const REUSED = { outcome: "reused" } as const

/** The S256 challenge of a verifier, or null for one RFC 7636 does not allow. */
const challengeOf = (verifier: string): Effect.Effect<string | null> =>
  VERIFIER.test(verifier)
    ? Effect.map(digestSha256Hex(verifier), (hex) => Base64Url.encode(Result.getOrThrow(Hex.decode(hex))))
    : Effect.succeed(null)

export abstract class OAuthGrantsObject<Env, Scope extends string> extends KeyedDurableObject<Env, string> {
  static readonly jobs = {
    /** Once a day while anything is left. */
    sweep: (now: number, { db }: OAuthGrantsObject<unknown, string>): Effect.Effect<number | null, unknown> =>
      Effect.map(db.transactSync((tx) => Rows.sweep(tx, now, now - DAY_MS)), (left) => (left ? now + DAY_MS : null)),
  }
  readonly #scopes: ReturnType<typeof scopeCodecs<Scope>>
  readonly #lifetimes: GrantLifetimes

  constructor(ctx: DurableObjectState, env: Env, options: HeraOAuthGrantsOptions<Scope>) {
    super(ctx, env, {
      ...options,
      key: options.key ?? grantsKey,
      migrations: options.migrations ?? OAUTH_GRANTS_MIGRATIONS,
    })
    this.#scopes = scopeCodecs(options.scope)
    this.#lifetimes = resolveLifetimes(options)
  }

  // ── user ───────────────────────────────────────────────────────────────────────────────────────

  /** Keeps the code for what the person has just agreed to. */
  storeCode(input: HeraStoreCode<Scope>, meta?: HeraRpcInvokeMeta) {
    const { jobs } = this
    const now = this.now()
    const [stored, { codeTtlMs }] = [this.#scopes, this.#lifetimes]
    return answer(this, {
      name: "grants.storeCode",
      kind: "user",
      input: stored.NewCode,
      handler: ({ code, clientId, redirectUri, challenge, scopes }) =>
        this.db.transactSync((tx) =>
          tx.gen(function* () {
            if (!(yield* Rows.mayConsent(tx, clientId, now))) return yield* ClientAccessCodes.make("consent_refused")
            yield* tx.exec(
              // What the person agreed to, copied from nowhere. posture-ignore: authority-mirrored-at-insert-only
              "INSERT INTO codes (hash, client_id, redirect_uri, challenge, scopes, expires_at) VALUES (?, ?, ?, ?, ?, ?)",
              [code, clientId, redirectUri, challenge, stored.write(scopes), now + codeTtlMs]
            )
            yield* jobs.ensure("sweep", now + DAY_MS)
            return { stored: true as const }
          })
        ),
    }, input, meta)
  }

  /** Turns a code into a grant and its first refresh token. */
  redeem(input: HeraRedeemCode, meta?: HeraRpcInvokeMeta) {
    const now = this.now()
    const [stored, { refreshTtlMs }] = [this.#scopes, this.#lifetimes]
    return answer(this, {
      name: "grants.redeem",
      kind: "user",
      input: Redeem,
      handler: ({ code, clientId, redirectUri, verifier, next }) =>
        Effect.flatMap(challengeOf(verifier), (challenge) =>
          this.#decide(clientId, (tx) =>
            SyncTx.gen(function* () {
              const [row] = yield* tx.query<Rows.CodeRow>("SELECT * FROM codes WHERE hash = ?", [code])
              if (row === undefined) return REFUSED
              const sameRedirect = redirectUri === null || redirectUri === row.redirect_uri
              if (row.client_id !== clientId || !sameRedirect || row.challenge !== challenge) return REFUSED
              if (row.grant_id !== null) {
                yield* Rows.endGrant(tx, row.grant_id)
                return REUSED
              }
              if (row.expires_at <= now) return REFUSED
              const grantId = crypto.randomUUID()
              yield* tx.exec("UPDATE codes SET grant_id = ? WHERE hash = ?", [grantId, code])
              // That same agreement. Taking it back deletes the row. posture-ignore: authority-mirrored-at-insert-only
              yield* tx.exec("INSERT INTO grants (id, client_id, scopes, created_at) VALUES (?, ?, ?, ?)", [grantId, clientId, row.scopes, now])
              yield* Rows.keepRefresh(tx, next, grantId, now + refreshTtlMs)
              return { outcome: "granted" as const, grantId, scopes: stored.read(row.scopes) }
            })
          )
        ),
    }, input, meta)
  }

  /** Spends a refresh token for the next one. */
  rotate(input: HeraRotateRefresh, meta?: HeraRpcInvokeMeta) {
    const now = this.now()
    const [stored, { refreshTtlMs }] = [this.#scopes, this.#lifetimes]
    return answer(this, {
      name: "grants.rotate",
      kind: "user",
      input: Rotate,
      handler: ({ presented, clientId, next }) =>
        this.#decide(clientId, (tx) =>
          SyncTx.gen(function* () {
            const [row] = yield* tx.query<Rows.RefreshRow>(
              `SELECT t.grant_id, t.expires_at, t.spent, g.client_id, g.scopes
               FROM refresh_tokens t JOIN grants g ON g.id = t.grant_id WHERE t.hash = ?`,
              [presented]
            )
            if (row === undefined || row.client_id !== clientId) return REFUSED
            if (row.spent === 1) {
              yield* Rows.endGrant(tx, row.grant_id)
              return REUSED
            }
            if (row.expires_at <= now) return REFUSED
            yield* tx.exec("UPDATE refresh_tokens SET spent = 1 WHERE hash = ?", [presented])
            yield* Rows.keepRefresh(tx, next, row.grant_id, now + refreshTtlMs)
            return { outcome: "granted" as const, grantId: row.grant_id, scopes: stored.read(row.scopes) }
          })
        ),
    }, input, meta)
  }

  /** What apps can still do in this person's name: the newest 200 grants. */
  listGrants(input: Nothing, meta?: HeraRpcInvokeMeta) {
    const now = this.now()
    const stored = this.#scopes
    const shown = ({ id, client_id, scopes, created_at }: Rows.GrantRow): HeraListedGrant<Scope> => ({
      grantId: id,
      clientId: client_id,
      scopes: stored.read(scopes),
      createdAt: new Date(created_at).toISOString(),
    })
    return answer(this, {
      name: "grants.listGrants",
      kind: "user",
      input: Nothing,
      handler: () =>
        this.#ifHeld([], (tx) => SyncTx.map(Rows.liveGrants(tx, now, GRANTS_LISTED), (rows) => rows.map(shown))),
    }, input, meta)
  }

  /** Ends one grant, and any code of its client that has not been used. Repeating it changes nothing. */
  revokeGrant(input: { readonly grantId: string }, meta?: HeraRpcInvokeMeta) {
    return answer(this, {
      name: "grants.revokeGrant",
      kind: "user",
      input: ByGrant,
      handler: ({ grantId }) =>
        this.#ifHeld({ revoked: false }, (tx) =>
          SyncTx.gen(function* () {
            const clientId = yield* Rows.endGrant(tx, grantId)
            if (clientId !== null) yield* Rows.dropUnusedCodes(tx, clientId)
            return { revoked: clientId !== null }
          })
        ),
    }, input, meta)
  }

  /** Ends all that this person let one app do. They may agree to it again. */
  revokeClient(input: { readonly clientId: string }, meta?: HeraRpcInvokeMeta) {
    return answer(this, {
      name: "grants.revokeClient",
      kind: "user",
      input: ByClient,
      handler: ({ clientId }) =>
        this.#ifHeld({ revoked: 0 }, (tx) => SyncTx.map(Rows.endClient(tx, clientId), (revoked) => ({ revoked }))),
    }, input, meta)
  }

  /** The same for a client that is gone for good: no consent for it is taken from here on. */
  retireClient(input: { readonly clientId: string }, meta?: HeraRpcInvokeMeta) {
    const now = this.now()
    return answer(this, {
      name: "grants.retireClient",
      kind: "user",
      input: ByClient,
      handler: ({ clientId }) =>
        this.db.transactSync((tx) =>
          SyncTx.gen(function* () {
            yield* Rows.retire(tx, clientId, now)
            return { revoked: yield* Rows.endClient(tx, clientId) }
          })
        ),
    }, input, meta)
  }

  /** Ends every grant of a person whose account is gone, and takes no more. */
  close(input: Nothing, meta?: HeraRpcInvokeMeta) {
    const now = this.now()
    return answer(this, {
      name: "grants.close",
      kind: "user",
      input: Nothing,
      handler: () =>
        this.db.transactSync((tx) =>
          SyncTx.gen(function* () {
            yield* tx.exec("INSERT OR IGNORE INTO closed (id, at) VALUES (1, ?)", [now])
            for (const table of ["refresh_tokens", "grants", "codes"]) yield* tx.exec(`DELETE FROM ${table}`)
            return { closed: true as const }
          })
        ),
    }, input, meta)
  }

  // ── client ─────────────────────────────────────────────────────────────────────────────────────

  /** Remembers a `private_key_jwt` assertion while it could pass. `first` is false for one that was seen. */
  spendAssertion(input: HeraSpendAssertion, meta?: HeraRpcInvokeMeta) {
    const { jobs } = this
    const now = this.now()
    const until = now + this.#lifetimes.assertionWindowMs
    return answer(this, {
      name: "grants.spendAssertion",
      kind: "client",
      input: Assertion,
      handler: ({ jti, expiresAt }) =>
        expiresAt > until || expiresAt <= now
          ? Effect.succeed({ first: false })
          : this.db.transactSync((tx) =>
              SyncTx.gen(function* () {
                yield* tx.exec("DELETE FROM assertions WHERE expires_at <= ?", [now])
                const kept = yield* tx.query("INSERT OR IGNORE INTO assertions (jti, expires_at) VALUES (?, ?) RETURNING jti", [jti, until])
                yield* jobs.ensure("sweep", now + DAY_MS)
                return { first: kept.length === 1 }
              })
            ),
    }, input, meta)
  }

  // ───────────────────────────────────────────────────────────────────────────────────────────────

  /** `read`, or `empty` in an object that holds nothing: asking stores nothing. */
  #ifHeld<A, E>(empty: A, read: (tx: Rows.Tx) => SyncEffect<A, E>) {
    return Effect.suspend(() => (this.isInitialized() ? this.db.transactSync(read) : Effect.succeed(empty)))
  }

  #decide<E>(clientId: string, decide: (tx: Rows.Tx) => SyncEffect<HeraGrantOutcome<Scope>, E>) {
    return Effect.tap(this.#ifHeld<HeraGrantOutcome<Scope>, E>(REFUSED, decide), ({ outcome }) =>
      outcome === "reused" ? this.logger.warn("oauth.grant_reused", { client_id: clientId }) : Effect.void
    )
  }
}
