import { SyncTx } from "../sql/sync-tx.js"
import type { HeraKeyedSyncTx, HeraSqlError, SyncEffect } from "../types.js"
import {
  type FenceRow,
  type HeraFenceDrainAllStatus,
  type HeraFenceDrainStatus,
  requireFenceFinite,
  requireFenceText,
} from "./types.js"

/** Irreversibly closes `fenceKey`: no new attempt may acquire it and every live `renew` fails. */
export function closeFence<Owner extends string>(
  tx: HeraKeyedSyncTx<Owner>,
  fenceKey: string,
  nowMs: number
): SyncEffect<void, HeraSqlError> {
  return SyncTx.gen(function* () {
    yield* requireFenceText("fence.close", "fenceKey", fenceKey)
    const at = yield* requireFenceFinite("fence.close", "nowMs", nowMs)
    yield* tx.exec(
      `INSERT INTO _hera_resource_fences (fence_key, closed_at, abandoned_until, updated_at)
       VALUES (?, ?, NULL, ?)
       ON CONFLICT(fence_key) DO UPDATE SET
         closed_at = COALESCE(_hera_resource_fences.closed_at, excluded.closed_at),
         updated_at = excluded.updated_at`,
      [fenceKey, at, at]
    )
  })
}

/** Irreversibly closes every fence key currently recorded in this Durable Object. */
export function closeAllFences<Owner extends string>(
  tx: HeraKeyedSyncTx<Owner>,
  nowMs: number
): SyncEffect<void, HeraSqlError> {
  return SyncTx.gen(function* () {
    const at = yield* requireFenceFinite("fence.closeAll", "nowMs", nowMs)
    yield* tx.exec("UPDATE _hera_resource_fences SET closed_at = COALESCE(closed_at, ?), updated_at = ?", [at, at])
  })
}

/** Whether every live attempt and abandoned-timeout window on `fenceKey` has drained by `nowMs`. */
export function fenceDrainStatus<Owner extends string>(
  tx: HeraKeyedSyncTx<Owner>,
  fenceKey: string,
  nowMs: number
): SyncEffect<HeraFenceDrainStatus, HeraSqlError> {
  return SyncTx.gen(function* () {
    yield* requireFenceText("fence.drainStatus", "fenceKey", fenceKey)
    const at = yield* requireFenceFinite("fence.drainStatus", "nowMs", nowMs)
    const [fence] = yield* tx.query<FenceRow>(
      "SELECT fence_key, closed_at, abandoned_until FROM _hera_resource_fences WHERE fence_key = ?",
      [fenceKey]
    )
    const [active] = yield* tx.query<{ n: number; max_lease: number | null }>(
      "SELECT COUNT(*) AS n, MAX(lease_until) AS max_lease FROM _hera_resource_fence_attempts WHERE fence_key = ? AND lease_until > ?",
      [fenceKey, at]
    )
    const closed = fence?.closed_at !== null && fence?.closed_at !== undefined
    const activeCount = Number(active?.n ?? 0)
    const activeMax = active?.max_lease === null || active?.max_lease === undefined ? null : Number(active.max_lease)
    const rawAbandoned =
      fence?.abandoned_until === null || fence?.abandoned_until === undefined ? null : Number(fence.abandoned_until)
    const abandonedUntil = rawAbandoned !== null && rawAbandoned > at ? rawAbandoned : null
    if (activeCount === 0 && abandonedUntil === null) {
      return { drained: true, closed } as const
    }
    return {
      drained: false,
      closed,
      waitUntilMs: Math.max(activeMax ?? 0, abandonedUntil ?? 0),
      activeCount,
      abandonedUntil,
    } as const
  })
}

/** Whether every fence key recorded in this Durable Object has drained by `nowMs` (safe to purge). */
export function fenceDrainStatusAll<Owner extends string>(
  tx: HeraKeyedSyncTx<Owner>,
  nowMs: number
): SyncEffect<HeraFenceDrainAllStatus, HeraSqlError> {
  return SyncTx.gen(function* () {
    const at = yield* requireFenceFinite("fence.drainStatusAll", "nowMs", nowMs)
    const attempts = yield* tx.query<{ fence_key: string; n: number; max_lease: number }>(
      `SELECT fence_key, COUNT(*) AS n, MAX(lease_until) AS max_lease
       FROM _hera_resource_fence_attempts
       WHERE lease_until > ?
       GROUP BY fence_key`,
      [at]
    )
    const abandoned = yield* tx.query<{ fence_key: string; abandoned_until: number }>(
      "SELECT fence_key, abandoned_until FROM _hera_resource_fences WHERE abandoned_until IS NOT NULL AND abandoned_until > ?",
      [at]
    )
    if (attempts.length === 0 && abandoned.length === 0) {
      return { drained: true } as const
    }
    let waitUntilMs = 0
    let activeCount = 0
    const keys = new Set<string>()
    for (const row of attempts) {
      keys.add(String(row.fence_key))
      activeCount += Number(row.n)
      waitUntilMs = Math.max(waitUntilMs, Number(row.max_lease))
    }
    for (const row of abandoned) {
      keys.add(String(row.fence_key))
      waitUntilMs = Math.max(waitUntilMs, Number(row.abandoned_until))
    }
    return { drained: false, waitUntilMs, activeCount, keys: [...keys].sort() } as const
  })
}
