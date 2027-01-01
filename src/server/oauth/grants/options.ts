import type * as Schema from "effect/Schema"
import type { HeraKeyedDurableObjectOptions } from "../../durable-object/keyed-do.js"

const MINUTE_MS = 60_000
const DAY_MS = 24 * 60 * MINUTE_MS

export interface HeraOAuthGrantsOptions<Scope extends string> extends HeraKeyedDurableObjectOptions<string> {
  readonly service: string
  /** The scopes an app can be granted, each the same in and out. A stored grant is read through it too. */
  readonly scope: Schema.Codec<Scope, Scope>
  /**
   * The longest a client assertion may still be taken after it arrives, tolerance included. One that
   * would outlive it is refused, since its `jti` would be forgotten first.
   */
  readonly assertionWindowMs: number
  /** How long a code works (default 60 s). */
  readonly codeTtlMs?: number | undefined
  /** How long an unused refresh token works (default 30 days). */
  readonly refreshTtlMs?: number | undefined
}

export interface GrantLifetimes {
  readonly codeTtlMs: number
  readonly refreshTtlMs: number
  readonly assertionWindowMs: number
}

/** Throws `RangeError` for a lifetime that is not a positive whole number. */
export function resolveLifetimes(options: HeraOAuthGrantsOptions<string>): GrantLifetimes {
  const lifetimes = {
    codeTtlMs: options.codeTtlMs ?? MINUTE_MS,
    refreshTtlMs: options.refreshTtlMs ?? 30 * DAY_MS,
    assertionWindowMs: options.assertionWindowMs,
  }
  for (const [name, value] of Object.entries(lifetimes)) {
    if (!Number.isSafeInteger(value) || value <= 0) throw new RangeError(`OAuthGrants: ${name} must be a positive whole number`)
  }
  return lifetimes
}
