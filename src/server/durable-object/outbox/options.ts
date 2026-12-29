import type { HeraTenantDurableObjectOptions } from "../types.js"
import {
  ALARM_HANDOFF_REARM_DELAY_MS,
  DEFAULT_ALARM_ERROR_BACKOFF_MS,
  DEFAULT_ALARM_HANDOFF_MS,
  DEFAULT_OUTBOX_BATCH_SIZE,
  DEFAULT_OUTBOX_MAX_ATTEMPTS,
  DEFAULT_STATE_OUTBOX_ALERT_AFTER_ATTEMPTS,
} from "./schema.js"
import type { HeraOutboxBackoffOptions, HeraOutboxOrdering } from "./types.js"

/** An object's resolved outbox settings: every option with its default applied. */
export interface HeraOutboxSettings {
  readonly batchSize: number
  readonly backoff: HeraOutboxBackoffOptions
  readonly ordering: HeraOutboxOrdering
  readonly maxAttempts: number
}

export function resolveOutboxSettings(
  options: HeraTenantDurableObjectOptions | undefined
): HeraOutboxSettings {
  const maxAttempts = options?.outboxMaxAttempts ?? DEFAULT_OUTBOX_MAX_ATTEMPTS
  return {
    batchSize: Math.max(1, options?.outboxBatchSize ?? DEFAULT_OUTBOX_BATCH_SIZE),
    backoff: options?.outboxBackoff ?? {},
    ordering: options?.outboxOrdering ?? "strict",
    maxAttempts: Number.isFinite(maxAttempts) ? Math.max(1, Math.floor(maxAttempts)) : DEFAULT_OUTBOX_MAX_ATTEMPTS,
  }
}

/** An object's resolved state outbox settings. The batch size is the event outbox's. */
export interface HeraStateOutboxSettings {
  readonly batchSize: number
  readonly backoff: HeraOutboxBackoffOptions
  readonly alertAfterAttempts: number
}

/** An object's resolved alarm settings: every option with its default and bounds applied. */
export interface HeraAlarmSettings {
  readonly errorBackoffMs: number
  readonly handoffMs: number
  /** How far ahead a handed-off pass's fallback wake is armed; never under the floor. */
  readonly rearmDelayMs: number
  readonly minDelayMs: number
  readonly jobConcurrency: number
}

/** `value` floored into `[min, max]`; anything that is not a finite number takes `fallback`. */
function boundedInteger(value: number | undefined, fallback: number, min: number, max: number): number {
  return value === undefined || !Number.isFinite(value) ? fallback : Math.min(max, Math.max(min, Math.floor(value)))
}

export function resolveStateOutboxSettings(
  options: HeraTenantDurableObjectOptions | undefined
): HeraStateOutboxSettings {
  return {
    batchSize: resolveOutboxSettings(options).batchSize,
    backoff: options?.stateOutboxBackoff ?? {},
    alertAfterAttempts: boundedInteger(
      options?.stateOutboxAlertAfterAttempts,
      DEFAULT_STATE_OUTBOX_ALERT_AFTER_ATTEMPTS,
      1,
      Number.MAX_SAFE_INTEGER
    ),
  }
}

/** Both durations stop at the default handoff: past it, the platform ends the invocation first. */
export function resolveAlarmSettings(options: HeraTenantDurableObjectOptions | undefined): HeraAlarmSettings {
  const minDelayMs = boundedInteger(options?.alarmMinDelayMs, 0, 0, DEFAULT_ALARM_HANDOFF_MS)
  return {
    errorBackoffMs: Math.max(100, options?.alarmErrorBackoffMs ?? DEFAULT_ALARM_ERROR_BACKOFF_MS),
    handoffMs: boundedInteger(options?.alarmHandoffMs, DEFAULT_ALARM_HANDOFF_MS, 1, DEFAULT_ALARM_HANDOFF_MS),
    rearmDelayMs: Math.max(ALARM_HANDOFF_REARM_DELAY_MS, minDelayMs),
    minDelayMs,
    jobConcurrency: boundedInteger(options?.alarmJobConcurrency, 1, 1, Number.MAX_SAFE_INTEGER),
  }
}
