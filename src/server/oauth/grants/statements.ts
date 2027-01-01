/** The SQL of a grants object. Each runs inside the caller's transaction. */
import { HeraRevocationLedger } from "../../durable-object/revocation/index.js"
import { SyncTx } from "../../durable-object/sql/sync-tx.js"
import type { HeraKeyedSyncTx } from "../../durable-object/types.js"

export type Tx = HeraKeyedSyncTx<string>

/** Retired clients, kept for good: a client id is never used again. */
const RETIRED = "oauth.client"

export interface CodeRow {
  readonly client_id: string
  readonly redirect_uri: string
  readonly challenge: string
  readonly scopes: string
  readonly expires_at: number
  readonly grant_id: string | null
}
export interface RefreshRow {
  readonly grant_id: string
  readonly expires_at: number
  readonly spent: number
  readonly client_id: string
  readonly scopes: string
}
export interface GrantRow {
  readonly id: string
  readonly client_id: string
  readonly scopes: string
  readonly created_at: number
}

/** Deletes one grant with every refresh token that came of it, and answers whose it was. */
export const endGrant = (tx: Tx, grantId: string) =>
  SyncTx.gen(function* () {
    yield* tx.exec("DELETE FROM refresh_tokens WHERE grant_id = ?", [grantId])
    const [ended] = yield* tx.query<{ client_id: string }>("DELETE FROM grants WHERE id = ? RETURNING client_id", [grantId])
    return ended?.client_id ?? null
  })

/** A code still in a browser would become a grant again. Used ones stay, so that a second use is seen. */
export const dropUnusedCodes = (tx: Tx, clientId: string) =>
  tx.exec("DELETE FROM codes WHERE client_id = ? AND grant_id IS NULL", [clientId])

/** Ends all that one client may do, and answers how many grants that was. */
export const endClient = (tx: Tx, clientId: string) =>
  SyncTx.gen(function* () {
    yield* tx.exec("DELETE FROM refresh_tokens WHERE grant_id IN (SELECT id FROM grants WHERE client_id = ?)", [clientId])
    const ended = yield* tx.query("DELETE FROM grants WHERE client_id = ? RETURNING id", [clientId])
    yield* dropUnusedCodes(tx, clientId)
    return ended.length
  })

export const retire = (tx: Tx, clientId: string, now: number) =>
  HeraRevocationLedger.record(tx, RETIRED, clientId, { nowMs: now })

/** Whether this person takes a new grant for this client. */
export const mayConsent = (tx: Tx, clientId: string, now: number) =>
  SyncTx.gen(function* () {
    if ((yield* tx.query("SELECT 1 FROM closed")).length > 0) return false
    return !(yield* HeraRevocationLedger.isRevoked(tx, RETIRED, clientId, now))
  })

export const keepRefresh = (tx: Tx, hash: string, grantId: string, expiresAt: number) =>
  tx.exec("INSERT INTO refresh_tokens (hash, grant_id, expires_at, spent) VALUES (?, ?, ?, 0)", [hash, grantId, expiresAt])

/** The grants a refresh token can still be used for, newest first. */
export const liveGrants = (tx: Tx, now: number, most: number) =>
  tx.query<GrantRow>(
    `SELECT id, client_id, scopes, created_at FROM grants g
     WHERE EXISTS (SELECT 1 FROM refresh_tokens t WHERE t.grant_id = g.id AND t.spent = 0 AND t.expires_at > ?)
     ORDER BY created_at DESC, id LIMIT ?`,
    [now, most]
  )

/**
 * Drops what has run out. `codesBefore` leaves a used code long enough to see it used again. A spent
 * refresh token stays as long as its grant, whatever its own age, for the same reason.
 */
export const sweep = (tx: Tx, now: number, codesBefore: number) =>
  SyncTx.gen(function* () {
    yield* tx.exec("DELETE FROM codes WHERE expires_at <= ?", [codesBefore])
    yield* tx.exec("DELETE FROM grants WHERE id NOT IN (SELECT grant_id FROM refresh_tokens WHERE spent = 0 AND expires_at > ?)", [now])
    yield* tx.exec("DELETE FROM refresh_tokens WHERE grant_id NOT IN (SELECT id FROM grants)")
    yield* tx.exec("DELETE FROM assertions WHERE expires_at <= ?", [now])
    const left = yield* tx.query(
      "SELECT 1 FROM codes UNION ALL SELECT 1 FROM refresh_tokens UNION ALL SELECT 1 FROM assertions LIMIT 1"
    )
    return left.length > 0
  })
