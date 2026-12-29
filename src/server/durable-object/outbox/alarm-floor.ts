import type { AlarmDriver } from "../alarm-driver.js"

/** An `AlarmDriver` under a floor, with what the alarm runner tells it. */
export interface FlooredAlarmDriver extends AlarmDriver {
  /** Drops the early timer and forgets what is armed, leaving the durable alarm alone: for a wake or a purge. */
  readonly reset: () => void
}

/**
 * Decorates the object's `AlarmDriver` with `alarmMinDelayMs`. At `0` every call passes through.
 *
 * Invariants above `0`:
 *  - No `set` reaches the driver for a time before `now + minDelayMs`.
 *  - A `set` the durable alarm already covers (armed in the future, at or before the target) is skipped,
 *    and shares that arm's outcome, so a caller never reports success for an arm that fails.
 *  - Work due before the floor also gets one in-memory timer at the earliest such time. An eviction
 *    drops the timer, never the durable alarm behind it.
 */
export function createFlooredAlarmDriver(deps: {
  readonly driver: () => AlarmDriver
  readonly now: () => number
  readonly minDelayMs: number
  /** Runs the work the early timer was set for. */
  readonly fireEarly: () => void
}): FlooredAlarmDriver {
  const { driver, now, minDelayMs } = deps
  let armed: { readonly at: number; readonly done: Promise<void> } | undefined
  let early: { readonly at: number; readonly timer: ReturnType<typeof setTimeout> } | undefined

  const reset = (): void => {
    if (early !== undefined) clearTimeout(early.timer)
    early = undefined
    armed = undefined
  }

  const armEarly = (atMs: number, nowMs: number): void => {
    if (early !== undefined && early.at <= atMs) return
    if (early !== undefined) clearTimeout(early.timer)
    const timer = setTimeout(() => {
      early = undefined
      deps.fireEarly()
    }, Math.max(0, atMs - nowMs))
    early = { at: atMs, timer }
  }

  return {
    set: (atMs) => {
      if (minDelayMs === 0) return driver().set(atMs)
      const nowMs = now()
      const targetAt = Math.max(atMs, nowMs + minDelayMs)
      if (atMs < targetAt) armEarly(atMs, nowMs)
      if (armed !== undefined && armed.at > nowMs && armed.at <= targetAt) return armed.done
      const entry = { at: targetAt, done: Promise.resolve(driver().set(targetAt)) }
      armed = entry
      entry.done.catch(() => {
        if (armed === entry) armed = undefined
      })
      return entry.done
    },
    get: async () => {
      const at = await driver().get()
      if (minDelayMs > 0 && at !== null && armed === undefined) armed = { at, done: Promise.resolve() }
      return at
    },
    clear: () => {
      reset()
      return driver().clear()
    },
    reset,
  }
}
