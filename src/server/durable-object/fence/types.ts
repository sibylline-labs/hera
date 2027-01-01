import { SyncTx } from "../sql/sync-tx.js"
import { HeraSqlError, type SyncEffect } from "../types.js"

/** Options for acquiring an attempt lease on one resource fence key. */
export interface HeraFenceAcquireOptions {
  readonly attemptId: string
  readonly leaseMs: number
  readonly nowMs: number
  /** When true, refuses acquisition while another live attempt still holds a lease on `fenceKey`. */
  readonly singleFlight?: boolean | undefined
}

/** Outcome of `HeraResourceFence.acquire`. */
export type HeraFenceAcquireResult =
  | { readonly ok: true; readonly attemptId: string; readonly leaseUntil: number }
  | { readonly ok: false; readonly reason: "closed" }
  | { readonly ok: false; readonly reason: "busy"; readonly waitUntilMs: number }

/** Options for renewing an active attempt's lease before the next external hop. */
export interface HeraFenceRenewOptions {
  readonly leaseMs: number
  readonly nowMs: number
}

/** Outcome of `HeraResourceFence.renew`. */
export type HeraFenceRenewResult =
  | { readonly ok: true; readonly leaseUntil: number }
  | { readonly ok: false; readonly reason: "closed" | "lost" }

/** Options for abandoning a timed-out or uncertain attempt without shrinking earlier fences. */
export interface HeraFenceAbandonOptions {
  readonly fenceUntil: number
  readonly nowMs: number
}

/** Drain state for one fence key at `nowMs`. */
export type HeraFenceDrainStatus =
  | { readonly drained: true; readonly closed: boolean }
  | {
      readonly drained: false
      readonly closed: boolean
      readonly waitUntilMs: number
      readonly activeCount: number
      readonly abandonedUntil: number | null
    }

/** Drain state across every fence key recorded in this Durable Object. */
export type HeraFenceDrainAllStatus =
  | { readonly drained: true }
  | {
      readonly drained: false
      readonly waitUntilMs: number
      readonly activeCount: number
      readonly keys: ReadonlyArray<string>
    }

export interface FenceRow {
  readonly fence_key: string
  readonly closed_at: number | null
  readonly abandoned_until: number | null
}

export function requireFenceText(operation: string, field: string, value: string): SyncEffect<string, HeraSqlError> {
  if (typeof value !== "string" || value.trim().length === 0) {
    return SyncTx.fail(new HeraSqlError({ operation, reason: `${field} must be a non-empty string` }))
  }
  return SyncTx.succeed(value)
}

export function requireFenceFinite(operation: string, field: string, value: number): SyncEffect<number, HeraSqlError> {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return SyncTx.fail(new HeraSqlError({ operation, reason: `${field} must be a finite number` }))
  }
  return SyncTx.succeed(Math.round(value))
}

export function requireFencePositive(operation: string, field: string, value: number): SyncEffect<number, HeraSqlError> {
  if (typeof value !== "number" || !Number.isFinite(value) || Math.round(value) <= 0) {
    return SyncTx.fail(new HeraSqlError({ operation, reason: `${field} must be a positive number` }))
  }
  return SyncTx.succeed(Math.round(value))
}
