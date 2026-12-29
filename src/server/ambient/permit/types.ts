import type { HeraMigration, HeraSqlError, SyncEffect } from "../../durable-object/types.js"
import type { HeraAmbientReader, HeraAmbientTx } from "../types.js"

/** How far a scope is trusted to act: observe only, speak and propose, or also act inside safe bounds. */
export type HeraAmbientPosture = "shadow" | "propose" | "autonomous_safe"

/**
 * The consumer's reading of who can see or write to a scope, passed on every call and never stored.
 * Anything but `internal` reads `shadow`, whatever posture the scope holds.
 */
export type HeraAmbientTrust = "internal" | "untrusted" | "external"

/** How people took a post. `ignored` is the consumer's call, once the post has had time to land. */
export type HeraAmbientFeedback = "positive" | "negative" | "ignored"

/**
 * What a post is. Nobody asked for the first three: unprompted speech, a proposal that waits for a
 * confirmation, and work done without one. A person in the scope asked for the invited two, so no
 * posture or budget refuses them; the caller answers for that claim, which Hera cannot check.
 */
export type HeraAmbientPostKind = "uninvited" | "proposal" | "autonomous" | "invited_proposal" | "invited_reply"

/** `open`: a confirmation now would claim it. `claimed`: another confirmation holds it. */
export type HeraProposalStatus = "open" | "claimed"

/** The numbers feedback moves. A decision's score is compared with the floor of what it would do. */
export interface HeraAmbientFloors {
  readonly replyFloor: number
  readonly workFloor: number
  readonly dailyUninvitedBudget: number
}

export interface HeraAmbientRange {
  readonly min: number
  readonly max: number
}

/** What one feedback adds to the floors and to the daily uninvited budget. */
export interface HeraAmbientStep {
  readonly floor: number
  readonly budget: number
}

export interface HeraAmbientBackoff {
  readonly bounds: { readonly [K in keyof HeraAmbientFloors]: HeraAmbientRange }
  readonly steps: { readonly [K in HeraAmbientFeedback]: HeraAmbientStep }
}

export interface HeraAmbientPermitOptions {
  /** Starts every table name; give each permit of one object its own. Default `ambient_permit`. */
  readonly tablePrefix?: string | undefined
  /** A scope's numbers until feedback or `setPosture` moves them. */
  readonly defaults?: Partial<HeraAmbientFloors & { readonly dailyProposalBudget: number }> | undefined
  readonly bounds?: Partial<HeraAmbientBackoff["bounds"]> | undefined
  readonly steps?: Partial<HeraAmbientBackoff["steps"]> | undefined
  /** How long a claimed proposal is its claimer's. Default 90 seconds. */
  readonly leaseMs?: number | undefined
  /** How long a proposal waits for a confirmation before its payload is deleted. Default 7 days. */
  readonly proposalTtlMs?: number | undefined
}

/** A scope as a decision reads it. Budgets count the UTC day `now` is in. */
export interface HeraAmbientPolicy extends HeraAmbientFloors {
  readonly scope: string
  readonly trust: HeraAmbientTrust
  /** The posture in force: `shadow` unless the scope is `internal`. */
  readonly posture: HeraAmbientPosture
  /** The posture stored, for an admin view; never decide on it. */
  readonly storedPosture: HeraAmbientPosture
  readonly uninvitedUsedToday: number
  readonly dailyProposalBudget: number
  readonly proposalsUsedToday: number
}

export interface HeraAmbientScope {
  readonly scope: string
  readonly trust: HeraAmbientTrust
}

export interface HeraAmbientPostureChange {
  readonly scope: string
  readonly posture: HeraAmbientPosture
  /** Who raised or lowered it, kept for audit. */
  readonly actor: string
  /** Numbers to start from, clamped to the bounds; each one absent returns to its default. */
  readonly floors?: Partial<HeraAmbientFloors & { readonly dailyProposalBudget: number }> | undefined
}

export type HeraAmbientReserve = HeraAmbientScope & { readonly thread?: string | null | undefined } & (
    | { readonly kind: "uninvited" | "autonomous" | "invited_reply" }
    | {
        readonly kind: "proposal" | "invited_proposal"
        /** The consumer's name for the work, handed back on the claim. */
        readonly workKind: string
        /** What the confirmed work needs, opaque to Hera; deleted once settled or expired. */
        readonly payload: string
      }
  )

export type HeraAmbientReserved =
  | { readonly granted: true; readonly id: number }
  /** `trust`: the scope is not internal. `posture`: too low for this kind. `budget`: spent today. */
  | { readonly granted: false; readonly reason: "trust" | "posture" | "budget" }

/** A leased proposal. `id` is a stable idempotency key; `id` and `attempt` are the token `settleProposal` checks. */
export interface HeraClaimedProposal {
  readonly id: number
  readonly attempt: number
  readonly scope: string
  readonly thread: string | null
  readonly workKind: string
  readonly payload: string
  readonly leaseUntil: number
}

/** The work's receipt, or `null` when it failed and the proposal may be confirmed again. */
export type HeraProposalOutcome = { readonly receipt: string } | null

/** Every `now` is epoch milliseconds. */
export interface HeraAmbientPermitDefinition {
  /** The permit's tables, as the migration of this version in the object's own sequence. */
  readonly migration: (version: number) => HeraMigration
  readonly policy: (db: HeraAmbientReader, scope: HeraAmbientScope, now: number) => SyncEffect<HeraAmbientPolicy, HeraSqlError>
  /** Sets the posture and resets the scope's floors and budgets. */
  readonly setPosture: (tx: HeraAmbientTx, change: HeraAmbientPostureChange, now: number) => SyncEffect<void, HeraSqlError>
  /** Puts the scope in `shadow` now, keeping its floors; `reserve` then grants only the invited kinds. */
  readonly mute: (tx: HeraAmbientTx, scope: string, now: number) => SyncEffect<void, HeraSqlError>
  /**
   * Re-reads the policy and, when it allows the post, records it and spends its budget. An invited
   * kind needs only an `internal` scope and spends none. Call it before posting.
   */
  readonly reserve: (tx: HeraAmbientTx, request: HeraAmbientReserve, now: number) => SyncEffect<HeraAmbientReserved, HeraSqlError>
  /**
   * The post is up as `ref`, the id a reaction or reply will name, unique in its scope. It opens a
   * proposal for confirmation. `false` when the id is not a reserved post.
   */
  readonly markPosted: (tx: HeraAmbientTx, id: number, ref: string) => SyncEffect<boolean, HeraSqlError>
  /** The post never went up: forget it and give its budget back. `false` when it is not reserved. */
  readonly release: (tx: HeraAmbientTx, id: number) => SyncEffect<boolean, HeraSqlError>
  /**
   * Leases the proposal posted as `ref` to one confirmation; `null` for every other one, for a scope
   * that is not `internal`, and once it is settled or expired. A lease that lapses may be claimed again.
   */
  readonly claimProposal: (
    tx: HeraAmbientTx,
    post: HeraAmbientScope & { readonly ref: string },
    now: number
  ) => SyncEffect<HeraClaimedProposal | null, HeraSqlError>
  /**
   * Whether `ref` is a proposal of either kind still waiting to settle; `null` for anything else, and
   * wherever `claimProposal` finds none. Writes nothing.
   */
  readonly proposalStatus: (
    db: HeraAmbientReader,
    post: HeraAmbientScope & { readonly ref: string },
    now: number
  ) => SyncEffect<HeraProposalStatus | null, HeraSqlError>
  /** Ends a claim: a receipt deletes the payload, `null` re-opens. `false` when the claim has moved on. */
  readonly settleProposal: (
    tx: HeraAmbientTx,
    claimed: Pick<HeraClaimedProposal, "id" | "attempt">,
    outcome: HeraProposalOutcome
  ) => SyncEffect<boolean, HeraSqlError>
  /** Applies the first feedback a post gets; answers the scope's new numbers, or `null` when nothing moved. */
  readonly recordFeedback: (
    tx: HeraAmbientTx,
    post: { readonly scope: string; readonly ref: string },
    feedback: HeraAmbientFeedback,
    now: number
  ) => SyncEffect<HeraAmbientFloors | null, HeraSqlError>
  /** Deletes the payloads of posts past `proposalTtlMs` and forgets old ones; answers how many expired. */
  readonly expire: (tx: HeraAmbientTx, now: number) => SyncEffect<number, HeraSqlError>
  /** When `expire` next has work, or `null`. */
  readonly nextExpiryAt: (db: HeraAmbientReader) => SyncEffect<number | null, HeraSqlError>
}
