import { SyncTx } from "../../durable-object/sql/sync-effect.js"
import type { HeraSqlError, SyncEffect } from "../../durable-object/types.js"
import type { HeraAmbientReader, HeraAmbientTx } from "../types.js"
import { calibrateFloors, clampTo } from "./calibrate.js"
import type { PermitContext } from "./schema.js"
import type {
  HeraAmbientFeedback,
  HeraAmbientFloors,
  HeraAmbientPolicy,
  HeraAmbientPostKind,
  HeraAmbientPosture,
  HeraAmbientPostureChange,
  HeraAmbientScope,
} from "./types.js"

interface ScopeRow {
  readonly posture: string
  readonly reply_floor: number
  readonly work_floor: number
  readonly uninvited_budget: number
  readonly proposal_budget: number
}

const DAY_MS = 86_400_000

/** The start of the UTC day `now` is in. */
export const dayStart = (now: number): number => now - (now % DAY_MS)

/** A stored posture, or `shadow` when it is none this version knows. */
function readPosture(stored: string | undefined): HeraAmbientPosture {
  return stored === "propose" || stored === "autonomous_safe" ? stored : "shadow"
}

export function readPolicy(
  permit: PermitContext,
  db: HeraAmbientReader,
  { scope, trust }: HeraAmbientScope,
  now: number
): SyncEffect<HeraAmbientPolicy, HeraSqlError> {
  return SyncTx.gen(function* () {
    const row = (yield* db.query<ScopeRow>(
      `SELECT posture, reply_floor, work_floor, uninvited_budget, proposal_budget FROM ${permit.scopes} WHERE scope = ?`,
      [scope]
    ))[0]
    const used = (yield* db.query<{ readonly uninvited: number; readonly proposals: number }>(
      `SELECT COUNT(CASE WHEN kind = 'uninvited' THEN 1 END) AS uninvited,
         COUNT(CASE WHEN kind IN ('proposal', 'autonomous') THEN 1 END) AS proposals
       FROM ${permit.posts} WHERE scope = ? AND at >= ?`,
      [scope, dayStart(now)]
    ))[0]
    const storedPosture = readPosture(row?.posture)
    return {
      scope,
      trust,
      posture: trust === "internal" ? storedPosture : "shadow",
      storedPosture,
      replyFloor: row?.reply_floor ?? permit.defaults.replyFloor,
      workFloor: row?.work_floor ?? permit.defaults.workFloor,
      dailyUninvitedBudget: row?.uninvited_budget ?? permit.defaults.dailyUninvitedBudget,
      uninvitedUsedToday: used?.uninvited ?? 0,
      dailyProposalBudget: row?.proposal_budget ?? permit.defaults.dailyProposalBudget,
      proposalsUsedToday: used?.proposals ?? 0,
    } satisfies HeraAmbientPolicy
  })
}

export function setPosture(
  permit: PermitContext,
  tx: HeraAmbientTx,
  change: HeraAmbientPostureChange,
  now: number
): SyncEffect<void, HeraSqlError> {
  const { bounds } = permit.backoff
  const floors = { ...permit.defaults, ...change.floors }
  const write = tx.exec(
    `INSERT INTO ${permit.scopes}
       (scope, posture, reply_floor, work_floor, uninvited_budget, proposal_budget, actor, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (scope) DO UPDATE SET posture = excluded.posture, reply_floor = excluded.reply_floor,
       work_floor = excluded.work_floor, uninvited_budget = excluded.uninvited_budget,
       proposal_budget = excluded.proposal_budget, actor = excluded.actor, updated_at = excluded.updated_at`,
    [
      change.scope,
      change.posture,
      clampTo(bounds.replyFloor, floors.replyFloor),
      clampTo(bounds.workFloor, floors.workFloor),
      Math.floor(clampTo(bounds.dailyUninvitedBudget, floors.dailyUninvitedBudget)),
      Math.max(0, Math.floor(floors.dailyProposalBudget)),
      change.actor,
      now,
    ]
  )
  return SyncTx.map(write, () => undefined)
}

export function muteScope(
  permit: PermitContext,
  tx: HeraAmbientTx,
  scope: string,
  now: number
): SyncEffect<void, HeraSqlError> {
  const { replyFloor, workFloor, dailyUninvitedBudget, dailyProposalBudget } = permit.defaults
  const write = tx.exec(
    `INSERT INTO ${permit.scopes}
       (scope, posture, reply_floor, work_floor, uninvited_budget, proposal_budget, actor, updated_at)
     VALUES (?, 'shadow', ?, ?, ?, ?, NULL, ?)
     ON CONFLICT (scope) DO UPDATE SET posture = 'shadow', actor = NULL, updated_at = excluded.updated_at`,
    [scope, replyFloor, workFloor, dailyUninvitedBudget, dailyProposalBudget, now]
  )
  return SyncTx.map(write, () => undefined)
}

export function recordFeedback(
  permit: PermitContext,
  tx: HeraAmbientTx,
  post: { readonly scope: string; readonly ref: string },
  feedback: HeraAmbientFeedback,
  now: number
): SyncEffect<HeraAmbientFloors | null, HeraSqlError> {
  return SyncTx.gen(function* () {
    const first = (yield* tx.exec(
      `UPDATE ${permit.posts} SET feedback = ? WHERE scope = ? AND ref = ? AND feedback IS NULL RETURNING kind`,
      [feedback, post.scope, post.ref]
    )).rows[0]
    if (first === undefined) return null
    const row = (yield* tx.query<ScopeRow>(
      `SELECT posture, reply_floor, work_floor, uninvited_budget, proposal_budget FROM ${permit.scopes} WHERE scope = ?`,
      [post.scope]
    ))[0]
    const before =
      row === undefined
        ? permit.defaults
        : { replyFloor: row.reply_floor, workFloor: row.work_floor, dailyUninvitedBudget: row.uninvited_budget }
    const after = calibrateFloors(before, feedback, first.kind as HeraAmbientPostKind, permit.backoff)
    yield* tx.exec(
      `INSERT INTO ${permit.scopes}
         (scope, posture, reply_floor, work_floor, uninvited_budget, proposal_budget, actor, updated_at)
       VALUES (?, 'shadow', ?, ?, ?, ?, NULL, ?)
       ON CONFLICT (scope) DO UPDATE SET reply_floor = excluded.reply_floor, work_floor = excluded.work_floor,
         uninvited_budget = excluded.uninvited_budget, updated_at = excluded.updated_at`,
      [post.scope, after.replyFloor, after.workFloor, after.dailyUninvitedBudget, permit.defaults.dailyProposalBudget, now]
    )
    return after
  })
}
