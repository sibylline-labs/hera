import { SyncTx } from "../sql/sync-tx.js"
import type { HeraKeyedSyncTx, HeraSqlError, SyncEffect } from "../types.js"
import {
  type FenceRow,
  type HeraFenceAbandonOptions,
  type HeraFenceAcquireOptions,
  type HeraFenceAcquireResult,
  type HeraFenceRenewOptions,
  type HeraFenceRenewResult,
  requireFenceFinite,
  requireFencePositive,
  requireFenceText,
} from "./types.js"

/**
 * Acquires a live attempt lease on `fenceKey`. Refuses if `fenceKey` is closed, or if `singleFlight`
 * is set and another live attempt has not expired. Does not alter `abandoned_until`.
 */
export function acquireFence<Owner extends string>(
  tx: HeraKeyedSyncTx<Owner>,
  fenceKey: string,
  options: HeraFenceAcquireOptions
): SyncEffect<HeraFenceAcquireResult, HeraSqlError> {
  return SyncTx.gen(function* () {
    yield* requireFenceText("fence.acquire", "fenceKey", fenceKey)
    yield* requireFenceText("fence.acquire", "attemptId", options.attemptId)
    const nowMs = yield* requireFenceFinite("fence.acquire", "nowMs", options.nowMs)
    const leaseMs = yield* requireFencePositive("fence.acquire", "leaseMs", options.leaseMs)
    yield* tx.exec(
      "INSERT OR IGNORE INTO _hera_resource_fences (fence_key, closed_at, abandoned_until, updated_at) VALUES (?, NULL, NULL, ?)",
      [fenceKey, nowMs]
    )
    const [fence] = yield* tx.query<FenceRow>(
      "SELECT fence_key, closed_at, abandoned_until FROM _hera_resource_fences WHERE fence_key = ?",
      [fenceKey]
    )
    if (fence?.closed_at !== null && fence?.closed_at !== undefined) {
      return { ok: false, reason: "closed" } as const
    }
    yield* tx.exec("DELETE FROM _hera_resource_fence_attempts WHERE fence_key = ? AND lease_until <= ?", [
      fenceKey,
      nowMs,
    ])
    if (options.singleFlight === true) {
      const [other] = yield* tx.query<{ max_lease: number | null }>(
        "SELECT MAX(lease_until) AS max_lease FROM _hera_resource_fence_attempts WHERE fence_key = ? AND attempt_id <> ? AND lease_until > ?",
        [fenceKey, options.attemptId, nowMs]
      )
      if (other?.max_lease !== null && other?.max_lease !== undefined) {
        return { ok: false, reason: "busy", waitUntilMs: Number(other.max_lease) } as const
      }
    }
    const leaseUntil = nowMs + leaseMs
    const [stored] = yield* tx.query<{ lease_until: number }>(
      `INSERT INTO _hera_resource_fence_attempts (fence_key, attempt_id, lease_until, created_at)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(fence_key, attempt_id) DO UPDATE SET
         lease_until = MAX(_hera_resource_fence_attempts.lease_until, excluded.lease_until)
       RETURNING lease_until`,
      [fenceKey, options.attemptId, leaseUntil, nowMs]
    )
    return {
      ok: true,
      attemptId: options.attemptId,
      leaseUntil: Number(stored?.lease_until ?? leaseUntil),
    } as const
  })
}

/**
 * Re-checks that `fenceKey` is open and `attemptId` still holds an unexpired lease, extending the
 * lease monotonically. Call before every subsequent external side effect inside a multi-hop step.
 */
export function renewFence<Owner extends string>(
  tx: HeraKeyedSyncTx<Owner>,
  fenceKey: string,
  attemptId: string,
  options: HeraFenceRenewOptions
): SyncEffect<HeraFenceRenewResult, HeraSqlError> {
  return SyncTx.gen(function* () {
    yield* requireFenceText("fence.renew", "fenceKey", fenceKey)
    yield* requireFenceText("fence.renew", "attemptId", attemptId)
    const nowMs = yield* requireFenceFinite("fence.renew", "nowMs", options.nowMs)
    const leaseMs = yield* requireFencePositive("fence.renew", "leaseMs", options.leaseMs)
    const [fence] = yield* tx.query<FenceRow>(
      "SELECT fence_key, closed_at, abandoned_until FROM _hera_resource_fences WHERE fence_key = ?",
      [fenceKey]
    )
    if (fence === undefined) return { ok: false, reason: "lost" } as const
    if (fence.closed_at !== null) return { ok: false, reason: "closed" } as const
    const target = nowMs + leaseMs
    const [updated] = yield* tx.query<{ lease_until: number }>(
      `UPDATE _hera_resource_fence_attempts
       SET lease_until = MAX(lease_until, ?)
       WHERE fence_key = ? AND attempt_id = ? AND lease_until > ?
       RETURNING lease_until`,
      [target, fenceKey, attemptId, nowMs]
    )
    if (updated === undefined) return { ok: false, reason: "lost" } as const
    return { ok: true, leaseUntil: Number(updated.lease_until) } as const
  })
}

/** Whether `fenceKey` is open and `attemptId` currently holds an unexpired lease at `nowMs`. */
export function isFenceHeld<Owner extends string>(
  tx: HeraKeyedSyncTx<Owner>,
  fenceKey: string,
  attemptId: string,
  nowMs: number
): SyncEffect<boolean, HeraSqlError> {
  return SyncTx.gen(function* () {
    yield* requireFenceText("fence.isHeld", "fenceKey", fenceKey)
    yield* requireFenceText("fence.isHeld", "attemptId", attemptId)
    const at = yield* requireFenceFinite("fence.isHeld", "nowMs", nowMs)
    const [row] = yield* tx.query<{ ok: number }>(
      `SELECT 1 AS ok FROM _hera_resource_fences f
       JOIN _hera_resource_fence_attempts a ON a.fence_key = f.fence_key
       WHERE f.fence_key = ? AND f.closed_at IS NULL AND a.attempt_id = ? AND a.lease_until > ?`,
      [fenceKey, attemptId, at]
    )
    return row !== undefined
  })
}

/**
 * Releases `attemptId` after its external call settled cleanly (reply received or never sent).
 * Never shrinks or clears `abandoned_until`, so earlier timed-out attempts keep their drain window.
 */
export function finishFenceAttempt<Owner extends string>(
  tx: HeraKeyedSyncTx<Owner>,
  fenceKey: string,
  attemptId: string
): SyncEffect<void, HeraSqlError> {
  return SyncTx.gen(function* () {
    yield* requireFenceText("fence.finish", "fenceKey", fenceKey)
    yield* requireFenceText("fence.finish", "attemptId", attemptId)
    yield* tx.exec("DELETE FROM _hera_resource_fence_attempts WHERE fence_key = ? AND attempt_id = ?", [
      fenceKey,
      attemptId,
    ])
  })
}

/**
 * Releases `attemptId` after a timeout or uncertain outcome where a remote RPC may still land,
 * raising `abandoned_until` monotonically to at least `max(fenceUntil, attempt.lease_until)`.
 */
export function abandonFenceAttempt<Owner extends string>(
  tx: HeraKeyedSyncTx<Owner>,
  fenceKey: string,
  attemptId: string,
  options: HeraFenceAbandonOptions
): SyncEffect<{ readonly abandonedUntil: number }, HeraSqlError> {
  return SyncTx.gen(function* () {
    yield* requireFenceText("fence.abandon", "fenceKey", fenceKey)
    yield* requireFenceText("fence.abandon", "attemptId", attemptId)
    const nowMs = yield* requireFenceFinite("fence.abandon", "nowMs", options.nowMs)
    const requested = yield* requireFenceFinite("fence.abandon", "fenceUntil", options.fenceUntil)
    const [existing] = yield* tx.query<{ lease_until: number }>(
      "SELECT lease_until FROM _hera_resource_fence_attempts WHERE fence_key = ? AND attempt_id = ?",
      [fenceKey, attemptId]
    )
    yield* tx.exec("DELETE FROM _hera_resource_fence_attempts WHERE fence_key = ? AND attempt_id = ?", [
      fenceKey,
      attemptId,
    ])
    const floor = Math.max(requested, existing === undefined ? 0 : Number(existing.lease_until))
    const [row] = yield* tx.query<{ abandoned_until: number }>(
      `INSERT INTO _hera_resource_fences (fence_key, closed_at, abandoned_until, updated_at)
       VALUES (?, NULL, ?, ?)
       ON CONFLICT(fence_key) DO UPDATE SET
         abandoned_until = MAX(COALESCE(_hera_resource_fences.abandoned_until, 0), excluded.abandoned_until),
         updated_at = excluded.updated_at
       RETURNING abandoned_until`,
      [fenceKey, floor, nowMs]
    )
    return { abandonedUntil: Number(row?.abandoned_until ?? floor) }
  })
}
