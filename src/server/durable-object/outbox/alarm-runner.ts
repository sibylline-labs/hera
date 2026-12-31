import * as Effect from "effect/Effect"
import type { HeraLogger } from "../../../core/logger/index.js"
import { sanitizeDefect } from "../../worker/defect.js"
import type { AlarmDriver } from "../alarm-driver.js"
import { createHold } from "../hold.js"
import { createFlooredAlarmDriver } from "./alarm-floor.js"
import {
  type AlarmSlotDeps,
  alarmFailureLogger,
  computeCompositeAlarmAt,
  rearmCompositeAlarmOnWake,
  syncCompositeAlarmSlot,
} from "./alarm-slot.js"
import { answerCompositePass } from "./composite-pass.js"
import type { HeraAlarmSettings } from "./options.js"
import type { HeraOutboxOrdering } from "./types.js"

/** Arms, or records, the time a pass wants to run next; `afterFailure` marks a failed pass's recovery time. */
export type ArmNext = (atMs: number, afterFailure?: boolean) => Promise<void>

/** The composite alarm of one object instance. */
export interface AlarmRunner {
  /** What a slot write needs to arm the composite time. */
  readonly slot: AlarmSlotDeps
  /** Arms the composite time after a write. */
  readonly sync: () => void
  /** Re-arms a lost alarm when the object wakes; a failure is logged. */
  readonly rearmOnWake: () => Promise<void>
  /** The body of `alarm()`. */
  readonly alarm: () => Promise<void>
  /** The body of `runCompositePass()`. */
  readonly compositePass: () => Promise<number | null>
  /** Drops the early timer and every handoff timer. */
  readonly cancelTimers: () => void
}

/**
 * Runs the composite pass, at most one at a time per instance.
 *
 * Invariants:
 *  - A pass still running after `handoffMs` is kept, and its alarm invocation returns before the
 *    platform's wall-time limit with a fallback wake `rearmDelayMs` ahead. The next wake on this
 *    instance joins the same pass, under a new handoff timer. A fresh instance rebuilds the work
 *    from job leases and pending outbox rows.
 *  - While a handed-off pass is kept, no slot sync moves the wake past that fallback: the pass may
 *    hold work no row shows (a domain slot is cleared before its hook runs).
 *  - Whoever joined the pass last takes its next time: the driver under `alarm()` and the early
 *    timer, the host under `compositePass()`, which never arms the driver, handoff included.
 *  - A fallback arm that fails rejects `alarm()`, so the platform retries it.
 *  - Nothing starts once the object is being purged.
 */
export function createAlarmRunner(deps: {
  readonly storage: DurableObjectStorage
  readonly now: () => number
  readonly ordering: HeraOutboxOrdering
  readonly settings: HeraAlarmSettings
  /** Resolved once, on first use, so a subclass's driver can read its own fields. */
  readonly createDriver: () => AlarmDriver
  readonly isInitialized: () => boolean
  /** True while `purgeStorage()` runs and after it. */
  readonly isSealed: () => boolean
  readonly runPass: (arm: ArmNext) => Promise<void>
  readonly logger: HeraLogger
  readonly logFields: Readonly<Record<string, unknown>>
  readonly service: string
}): AlarmRunner {
  const { storage, now, ordering, isInitialized, logger, logFields, service } = deps
  const { handoffMs, rearmDelayMs, minDelayMs } = deps.settings
  const logFailure = alarmFailureLogger({ logger, logFields, service })
  const onArmFailure = logFailure("hera.alarm.arm_failed")
  const hostPass = createHold()
  const handoffTimers = new Set<ReturnType<typeof setTimeout>>()
  let inner: AlarmDriver | undefined
  let active: Promise<void> | undefined
  /** The fallback wake of a pass that was handed off and that no invocation has rejoined. */
  let fallbackAt: number | null = null

  const driver = createFlooredAlarmDriver({
    driver: () => (inner ??= deps.createDriver()),
    now,
    minDelayMs,
    fireEarly: () => {
      if (active !== undefined || deps.isSealed() || !isInitialized()) return
      armNext = armDriver
      start()
    },
  })
  const armDriver: ArmNext = (atMs) => driver.set(atMs)
  let armNext = armDriver

  const slot: AlarmSlotDeps = {
    storage,
    now,
    driver: () => driver,
    onArmFailure,
    armsDeferred: hostPass.held,
    fallbackAt: () => fallbackAt,
    ordering,
  }

  const start = (): Promise<void> => {
    const pass: Promise<void> = deps.runPass((atMs, afterFailure) => armNext(atMs, afterFailure)).finally(() => {
      active = undefined
      fallbackAt = null
    })
    active = pass
    // A kept or early pass has no awaiter; its defect is already logged by the pass itself.
    pass.catch(() => undefined)
    return pass
  }

  /** Runs or joins the pass; answers the fallback wake when it outlives `handoffMs`, else `null`. */
  const race = async (arm: ArmNext, armFallback: ArmNext): Promise<number | null> => {
    // This wake consumed the durable alarm, and the pass covers what the early timer was set for.
    driver.reset()
    armNext = arm
    fallbackAt = null
    const pass = active ?? start()
    let timer!: ReturnType<typeof setTimeout>
    const handoff = new Promise<true>((resolve) => {
      timer = setTimeout(() => resolve(true), handoffMs)
      handoffTimers.add(timer)
    })
    const late = await Promise.race([pass.then(() => false), handoff]).finally(() => {
      clearTimeout(timer)
      handoffTimers.delete(timer)
    })
    if (!late) return null
    if (active !== pass) {
      await pass
      return null
    }
    if (!isInitialized()) return null
    const wakeAt = now() + rearmDelayMs
    fallbackAt = wakeAt
    // hera-allow: raw-effect-run
    Effect.runFork(logger.warn("hera.alarm.handoff", { ...logFields, service, handoffMs, wakeAt }))
    await armFallback(wakeAt)
    return wakeAt
  }

  return {
    slot,
    sync: () => void syncCompositeAlarmSlot(slot, now()),
    rearmOnWake: () => rearmCompositeAlarmOnWake(slot, isInitialized).catch(logFailure("hera.alarm.rearm_failed")),
    alarm: async () => {
      if (!isInitialized()) return
      await race(armDriver, async (wakeAt) => {
        try {
          await driver.set(wakeAt)
        } catch (err) {
          onArmFailure(err)
          throw sanitizeDefect(err)
        }
      })
    },
    compositePass: () =>
      answerCompositePass({
        isInitialized,
        deferArms: hostPass.during,
        runPass: (record) => race(record, async () => undefined),
        pendingAt: (afterMs) => computeCompositeAlarmAt(storage.sql, ordering, afterMs),
        now,
      }),
    cancelTimers: () => {
      driver.reset()
      for (const timer of handoffTimers) clearTimeout(timer)
      handoffTimers.clear()
    },
  }
}
