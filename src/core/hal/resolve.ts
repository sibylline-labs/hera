/**
 * `resolveHalNext`: lets a chooser (a model, a rule, any effect) pick the `next` link out of links
 * the caller already built.
 *
 * Invariants:
 *  - Closed world: a chooser answers a key of `candidates` and nothing else. It is never shown a
 *    link, only each key with its `why`, and cannot return an `href`, a `verb` or `args`: that does
 *    not compile, and a key that is not the map's own (`Object.hasOwn`) takes the fallback.
 *  - It fails open: a chooser that is slow, fails, throws or declines yields `fallback`, the same
 *    link for the same candidates every time.
 */

import * as Cause from "effect/Cause"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Option from "effect/Option"
import type { HalActionLink } from "./schema.js"

/** How long a chooser gets when the caller names no `timeoutMs`. */
export const HAL_DEFAULT_CHOOSE_TIMEOUT_MS = 1_200

export interface ResolveHalNextOptions<K extends string, E, R> {
  /** Every link that may be answered, hydrated and authorised by the caller. */
  readonly candidates: Readonly<Record<K, HalActionLink>>
  /** The candidate to answer when the chooser gives none. Absent, `link` is `undefined` then. */
  readonly fallback?: NoInfer<K> | undefined
  /** Picks a key from `criteria` (each candidate's `why`, or its key), or `undefined` to decline. */
  readonly choose: (criteria: Readonly<Record<K, string>>) => Effect.Effect<NoInfer<K> | undefined, E, R>
  /** Default 1200. */
  readonly timeoutMs?: number | undefined
}

/** Why the fallback was answered. */
export type HalFallbackReason = "no_candidates" | "timeout" | "failed" | "defect" | "declined" | "unknown_key"

export type HalResolvedNext<K extends string> =
  | { readonly source: "chosen"; readonly key: K; readonly link: HalActionLink }
  | {
      readonly source: "fallback"
      readonly key: K | undefined
      /** `undefined` when `fallback` names no candidate, so a shaped response carries no `next`. */
      readonly link: HalActionLink | undefined
      readonly reason: HalFallbackReason
    }

export function resolveHalNext<const K extends string, E, R>(
  options: ResolveHalNextOptions<K, E, R>
): Effect.Effect<HalResolvedNext<K>, never, R> {
  const { candidates, choose, fallback } = options
  const timeoutMs = options.timeoutMs ?? HAL_DEFAULT_CHOOSE_TIMEOUT_MS

  const fallBack = (reason: HalFallbackReason): HalResolvedNext<K> =>
    fallback !== undefined && Object.hasOwn(candidates, fallback)
      ? { source: "fallback", key: fallback, link: candidates[fallback], reason }
      : { source: "fallback", key: undefined, link: undefined, reason }

  const settle = (exit: Exit.Exit<Option.Option<K | undefined>, E>): HalResolvedNext<K> => {
    if (Exit.isFailure(exit)) return fallBack(Cause.hasDies(exit.cause) ? "defect" : "failed")
    if (Option.isNone(exit.value)) return fallBack("timeout")
    const key = exit.value.value
    if (key === undefined) return fallBack("declined")
    if (typeof key !== "string" || !Object.hasOwn(candidates, key)) return fallBack("unknown_key")
    return { source: "chosen", key, link: candidates[key] }
  }

  return Effect.suspend(() => {
    const entries = Object.entries<HalActionLink>(candidates)
    if (entries.length === 0) return Effect.succeed(fallBack("no_candidates"))
    const criteria = Object.fromEntries(entries.map(([key, link]) => [key, link.why ?? key])) as Record<K, string>
    return Effect.suspend(() => choose(criteria)).pipe(
      Effect.timeoutOption(timeoutMs),
      Effect.exit,
      Effect.map(settle)
    )
  })
}
