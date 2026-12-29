import { SyncTx } from "../../durable-object/sql/sync-effect.js"
import type { HeraSqlError, SyncEffect } from "../../durable-object/types.js"
import type { HeraAmbientReader, HeraAmbientTx } from "../types.js"
import { LIVE_STATES, PROPOSAL_KINDS, type PermitContext } from "./schema.js"
import { dayStart, readPolicy } from "./scopes.js"
import type {
  HeraAmbientPolicy,
  HeraAmbientPostKind,
  HeraAmbientReserve,
  HeraAmbientReserved,
} from "./types.js"

/** Why a post of `kind` is refused under `policy`, or `null` when it is allowed. Pure. */
export function refusalOf(
  policy: HeraAmbientPolicy,
  kind: HeraAmbientPostKind
): Extract<HeraAmbientReserved, { granted: false }>["reason"] | null {
  if (policy.trust !== "internal") return "trust"
  if (kind === "invited_proposal" || kind === "invited_reply") return null
  if (policy.posture === "shadow") return "posture"
  if (kind === "autonomous" && policy.posture !== "autonomous_safe") return "posture"
  const spent =
    kind === "uninvited"
      ? policy.uninvitedUsedToday >= policy.dailyUninvitedBudget
      : policy.proposalsUsedToday >= policy.dailyProposalBudget
  return spent ? "budget" : null
}

export function reservePost(
  permit: PermitContext,
  tx: HeraAmbientTx,
  request: HeraAmbientReserve,
  now: number
): SyncEffect<HeraAmbientReserved, HeraSqlError> {
  return SyncTx.gen(function* () {
    yield* expirePosts(permit, tx, now)
    const reason = refusalOf(yield* readPolicy(permit, tx, request, now), request.kind)
    if (reason !== null) {
      return { granted: false, reason } satisfies HeraAmbientReserved
    }
    const proposal = request.kind === "proposal" || request.kind === "invited_proposal" ? request : undefined
    yield* permit.machine.insert(tx, {
      scope: request.scope,
      thread: request.thread ?? null,
      kind: request.kind,
      work_kind: proposal?.workKind ?? null,
      payload: proposal?.payload ?? null,
      state: "reserved",
      at: now,
      attempts: 0,
    })
    const created = yield* tx.query<{ readonly id: number }>("SELECT last_insert_rowid() AS id")
    return { granted: true, id: Number(created[0]?.id) } satisfies HeraAmbientReserved
  })
}

export function markPosted(
  permit: PermitContext,
  tx: HeraAmbientTx,
  id: number,
  ref: string
): SyncEffect<boolean, HeraSqlError> {
  return SyncTx.gen(function* () {
    const opened = yield* permit.machine.transition(tx, id, {
      from: ["reserved"],
      to: "open",
      where: PROPOSAL_KINDS,
      set: { ref },
    })
    if (opened.matched) return true
    const posted = yield* permit.machine.transition(tx, id, { from: ["reserved"], to: "posted", set: { ref } })
    return posted.matched
  })
}

export function releasePost(permit: PermitContext, tx: HeraAmbientTx, id: number): SyncEffect<boolean, HeraSqlError> {
  const dropped = tx.exec(`DELETE FROM ${permit.posts} WHERE id = ? AND state = 'reserved' RETURNING id`, [id])
  return SyncTx.map(dropped, (result) => result.rows.length > 0)
}

/**
 * Expires the live posts past the TTL, their payloads deleted, and forgets ended ones. A row stays
 * at least through its own UTC day, so forgetting never gives a budget back.
 */
export function expirePosts(permit: PermitContext, tx: HeraAmbientTx, now: number): SyncEffect<number, HeraSqlError> {
  return SyncTx.gen(function* () {
    const before = now - permit.proposalTtlMs
    const stale = yield* tx.query<{ readonly id: number }>(
      `SELECT id FROM ${permit.posts} WHERE at <= ? AND ${LIVE_STATES} AND (lease_until IS NULL OR lease_until <= ?)`,
      [before, now]
    )
    for (const { id } of stale) {
      yield* permit.machine.transition(tx, id, {
        from: ["reserved", "open", "claimed"],
        to: "expired",
        set: { payload: null, lease_until: null },
      })
    }
    yield* tx.exec(`DELETE FROM ${permit.posts} WHERE at <= ? AND at < ? AND NOT (${LIVE_STATES})`, [
      before,
      dayStart(now),
    ])
    return stale.length
  })
}

export function readNextExpiryAt(permit: PermitContext, db: HeraAmbientReader): SyncEffect<number | null, HeraSqlError> {
  const read = db.query<{ readonly at: number | null }>(
    `SELECT MIN(MAX(at + ?, COALESCE(lease_until, 0))) AS at FROM ${permit.posts} WHERE ${LIVE_STATES}`,
    [permit.proposalTtlMs]
  )
  return SyncTx.map(read, (rows) => rows[0]?.at ?? null)
}
