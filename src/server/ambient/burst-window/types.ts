import type { HeraMigration, HeraSqlError, SyncEffect } from "../../durable-object/types.js"
import type { HeraAmbientReader, HeraAmbientTx } from "../types.js"

export interface HeraBurstWindowOptions {
  /** Starts every table name; give each window of one object its own. Default `ambient_burst`. */
  readonly tablePrefix?: string | undefined
  /** A burst flushes once its thread has been quiet this long. Default 20 seconds. */
  readonly quiescenceMs?: number | undefined
  /** A burst flushes this long after its first message, however busy its thread is. Default 2 minutes. */
  readonly maxWindowMs?: number | undefined
  /** The most messages one burst holds; the last of them flushes it at once. Default 50. */
  readonly maxMessages?: number | undefined
  /** How long a claimed burst is its claimer's. Default 90 seconds. */
  readonly leaseMs?: number | undefined
  /** How many leases a burst gets before it is purged with its payloads. Default 2. */
  readonly maxAttempts?: number | undefined
  /** How long an event id or a claim is remembered; set it past the source's last redelivery. Default 1 day. */
  readonly dedupTtlMs?: number | undefined
}

/** One thing that is answered at most once, whichever events report it. */
export interface HeraBurstClaim {
  readonly scope: string
  /** What is claimed, such as a message id. */
  readonly key: string
  /** Why, so one message can be claimed once per purpose. */
  readonly kind: string
}

/** The raw text a burst holds until it is settled or purged. Hera never parses it. */
export interface HeraBurstMessage {
  readonly payload: string
  /** Flushes the thread's burst now, for a direct summon. */
  readonly immediate?: boolean | undefined
}

export interface HeraBurstEvent {
  /** The source's delivery id; a second event with it is a duplicate. */
  readonly eventId: string
  readonly scope: string
  /** Groups messages inside the scope; `null` or absent is the scope's own thread. */
  readonly thread?: string | null | undefined
  /** Taken in the same transaction; when it is already held the event is a duplicate. */
  readonly claim?: Omit<HeraBurstClaim, "scope"> | undefined
  /** Buffered into the thread's burst; absent for an event that only needs dedup or a claim. */
  readonly message?: HeraBurstMessage | undefined
}

export type HeraBurstStaged =
  /** Seen before: by its event id, or by the claim it asked for. */
  | { readonly status: "duplicate"; readonly by: "event" | "claim" }
  /** In a burst that is due at `flushAt`. */
  | { readonly status: "buffered"; readonly burstId: number; readonly flushAt: number }
  /** New, with no message to buffer: the caller handles it now. */
  | { readonly status: "accepted" }

/** A leased burst. `id` and `attempt` are the token `settle` checks. */
export interface HeraClaimedBurst {
  readonly id: number
  readonly attempt: number
  readonly scope: string
  readonly thread: string | null
  readonly firstAt: number
  readonly leaseUntil: number
  readonly messages: ReadonlyArray<{
    readonly eventId: string
    readonly at: number
    readonly payload: string
  }>
}

export interface HeraBurstClaimed {
  /** The oldest due burst, or `null` when none is due. */
  readonly burst: HeraClaimedBurst | null
  /** Bursts dropped unsettled with their payloads, out of attempts. Worth a log line when not 0. */
  readonly purged: number
}

/** Every `now` is epoch milliseconds. */
export interface HeraBurstWindowDefinition {
  /** The window's tables, as the migration of this version in the object's own sequence. */
  readonly migration: (version: number) => HeraMigration
  readonly stage: (tx: HeraAmbientTx, event: HeraBurstEvent, now: number) => SyncEffect<HeraBurstStaged, HeraSqlError>
  /** Takes a claim outside `stage`: `true` the first time, `false` while it is remembered. */
  readonly claimOnce: (tx: HeraAmbientTx, claim: HeraBurstClaim, now: number) => SyncEffect<boolean, HeraSqlError>
  /** Purges spent bursts, then closes and leases the oldest due one. */
  readonly claimDue: (tx: HeraAmbientTx, now: number) => SyncEffect<HeraBurstClaimed, HeraSqlError>
  /** Deletes a claimed burst and its payloads. `false` when the lease lapsed and the burst moved on. */
  readonly settle: (
    tx: HeraAmbientTx,
    claimed: Pick<HeraClaimedBurst, "id" | "attempt">
  ) => SyncEffect<boolean, HeraSqlError>
  /** When `claimDue` next has work: a flush, or a lease that lapses. `null` when no burst is stored. */
  readonly nextFlushAt: (db: HeraAmbientReader) => SyncEffect<number | null, HeraSqlError>
}
