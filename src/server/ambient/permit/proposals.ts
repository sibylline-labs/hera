import { SyncTx } from "../../durable-object/sql/sync-effect.js"
import type { HeraSqlError, SyncEffect } from "../../durable-object/types.js"
import type { HeraAmbientReader, HeraAmbientTx } from "../types.js"
import { expirePosts } from "./posts.js"
import { PROPOSAL_KINDS, type PermitContext } from "./schema.js"
import type { HeraAmbientScope, HeraClaimedProposal, HeraProposalOutcome, HeraProposalStatus } from "./types.js"

interface ProposalRow {
  readonly id: number
  readonly thread: string | null
  readonly work_kind: string
  readonly payload: string
  readonly attempts: number
}

export function claimProposal(
  permit: PermitContext,
  tx: HeraAmbientTx,
  post: HeraAmbientScope & { readonly ref: string },
  now: number
): SyncEffect<HeraClaimedProposal | null, HeraSqlError> {
  return SyncTx.gen(function* () {
    if (post.trust !== "internal") return null
    yield* expirePosts(permit, tx, now)
    const row = (yield* tx.query<ProposalRow>(
      `SELECT id, thread, work_kind, payload, attempts FROM ${permit.posts}
       WHERE scope = ? AND ref = ? AND ${PROPOSAL_KINDS} AND state IN ('open', 'claimed')`,
      [post.scope, post.ref]
    ))[0]
    if (row === undefined) return null
    const attempt = row.attempts + 1
    const leaseUntil = now + permit.leaseMs
    const { matched } = yield* permit.machine.transition(tx, row.id, {
      from: ["open", "claimed"],
      to: "claimed",
      where: "lease_until IS NULL OR lease_until <= ?",
      params: [now],
      set: { attempts: attempt, lease_until: leaseUntil },
    })
    if (!matched) return null
    const { id, thread, work_kind: workKind, payload } = row
    return { id, attempt, scope: post.scope, thread, workKind, payload, leaseUntil } satisfies HeraClaimedProposal
  })
}

export function readProposalStatus(
  permit: PermitContext,
  db: HeraAmbientReader,
  post: HeraAmbientScope & { readonly ref: string },
  now: number
): SyncEffect<HeraProposalStatus | null, HeraSqlError> {
  if (post.trust !== "internal") return SyncTx.succeed(null)
  const read = db.query<{ readonly at: number; readonly lease_until: number | null }>(
    `SELECT at, lease_until FROM ${permit.posts}
     WHERE scope = ? AND ref = ? AND ${PROPOSAL_KINDS} AND state IN ('open', 'claimed')`,
    [post.scope, post.ref]
  )
  return SyncTx.map(read, ([row]) => {
    if (row === undefined) return null
    if (row.lease_until !== null && row.lease_until > now) return "claimed"
    return row.at <= now - permit.proposalTtlMs ? null : "open"
  })
}

export function settleProposal(
  permit: PermitContext,
  tx: HeraAmbientTx,
  claimed: Pick<HeraClaimedProposal, "id" | "attempt">,
  outcome: HeraProposalOutcome
): SyncEffect<boolean, HeraSqlError> {
  const ended =
    outcome === null
      ? permit.machine.transition(tx, claimed.id, {
          from: ["claimed"],
          to: "open",
          where: "attempts = ?",
          params: [claimed.attempt],
          set: { lease_until: null },
        })
      : permit.machine.transition(tx, claimed.id, {
          from: ["claimed"],
          to: "settled",
          where: "attempts = ?",
          params: [claimed.attempt],
          set: { lease_until: null, payload: null, receipt: outcome.receipt },
        })
  return SyncTx.map(ended, (result) => result.matched)
}
