import * as Effect from "effect/Effect"
import type { HeraLogger } from "../../core/logger/index.js"
import { safeDefectFields } from "../worker/defect.js"
import type { AlarmDriver } from "./alarm-driver.js"
import { liftCallbackResult } from "../../core/fn/callback-result.js"

/** What `beforePurge` and `afterPurge` may answer: an Effect, a Promise or nothing. */
export type BeforePurgeResult = Effect.Effect<void, unknown, never> | Promise<void> | void

/** How long the reset waits for `afterPurge`. */
const AFTER_PURGE_LIMIT_MS = 10_000

/** Per-instance single-flight and idempotent purge controller for a Durable Object. */
export interface DurableObjectPurger {
  readonly isPurging: () => boolean
  readonly isPurged: () => boolean
  readonly purge: () => Promise<void>
}

interface PurgeDeps {
  readonly ctx: DurableObjectState
  readonly driver: () => AlarmDriver
  readonly beforePurge: () => BeforePurgeResult
  readonly afterPurge: () => BeforePurgeResult
  readonly logger: HeraLogger
  readonly logFields: Readonly<Record<string, unknown>>
}

/**
 * Runs the host's `afterPurge` and never rejects: the storage is gone, so there is nothing left to
 * retry. A plain timer bounds it, because an uninterruptible Effect would hold `Effect.timeout`.
 */
async function runAfterPurge(deps: PurgeDeps): Promise<void> {
  let timer!: ReturnType<typeof setTimeout>
  const late = new Promise<Record<string, unknown>>((resolve) => {
    timer = setTimeout(() => resolve({ reason: "timeout", limitMs: AFTER_PURGE_LIMIT_MS }), AFTER_PURGE_LIMIT_MS)
  })
  // hera-allow: raw-effect-run
  const hook = Effect.runPromise(Effect.suspend(() => liftCallbackResult(deps.afterPurge()))).then(
    () => undefined,
    (defect: unknown) => ({ reason: "failed", ...safeDefectFields(defect) })
  )
  const failure = await Promise.race([hook, late])
  clearTimeout(timer)
  if (failure === undefined) return
  // hera-allow: raw-effect-run
  Effect.runFork(deps.logger.error("hera.purge.after_purge_failed", { ...deps.logFields, ...failure }))
}

/**
 * Empties a Hera Durable Object, in this order:
 *  1. clear the driver's alarm, so a failure past this point leaves nothing to wake and a retry
 *     finishes;
 *  2. `beforePurge`, the host's teardown (a Pi harness disposes here, since a live harness keeps
 *     running against dropped tables). A failure rejects the purge with the data intact and no alarm
 *     armed, so the caller retries it (a purge door that answers `{ ok: false }` is retried);
 *  3. mark the object purged, with no await before `deleteAll` is called: from here `this.db` refuses
 *     every statement and every re-initialisation, so a request that awaited across the purge cannot
 *     re-create the storage it empties. `beforePurge` runs before the mark, so a host
 *     draining its in-flight writes there still writes;
 *  4. `ctx.storage.deleteAll()`. A failure rejects the purge;
 *  5. `afterPurge`, where the host tells others the storage is gone. It is bounded, and its failure is
 *     logged rather than rejected (`runAfterPurge`);
 *  6. `ctx.abort()` on the next macrotask. A synchronous abort rejects the caller of an RPC that has
 *     already succeeded, so a purge door that retries on failure would never settle. A request that
 *     interleaves in that one-macrotask window is refused by the mark.
 *
 * A marked object is always reset, whatever steps 4 and 5 did: after a failed delete, the caller's
 * retry reaches a fresh instance and runs in full.
 */
async function purgeDurableObjectStorage(deps: PurgeDeps & { readonly markPurged: () => void }): Promise<void> {
  await deps.driver().clear()
  // hera-allow: raw-effect-run
  await Effect.runPromise(liftCallbackResult(deps.beforePurge()))
  deps.markPurged()
  try {
    await deps.ctx.storage.deleteAll()
    await runAfterPurge(deps)
  } finally {
    setTimeout(() => deps.ctx.abort("hera.purge"), 0)
  }
}

/**
 * Builds the per-instance `purgeStorage()` coordinator. Concurrent callers share one in-flight purge,
 * and once the object is marked purged every later call shares that purge's outcome, without touching
 * dropped tables. A failure before the mark resets `isPurging()` and clears the active slot, so a
 * retry runs in full.
 */
export function createDurableObjectPurger(
  deps: PurgeDeps & {
    /** Drops the in-memory alarm timers: first thing, and again for any a `beforePurge` write set. */
    readonly cancelTimers: () => void
  }
): DurableObjectPurger {
  let purging = false
  let purged = false
  let active: Promise<void> | undefined
  return {
    isPurging: () => purging,
    isPurged: () => purged,
    purge(): Promise<void> {
      if (active !== undefined) return active
      purging = true
      deps.cancelTimers()
      const run = purgeDurableObjectStorage({
        ...deps,
        markPurged: () => {
          purged = true
        },
      }).finally(() => {
        deps.cancelTimers()
        purging = false
        if (!purged) active = undefined
      })
      active = run
      return run
    },
  }
}
