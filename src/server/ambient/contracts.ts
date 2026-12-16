import type * as Effect from "effect/Effect"
import type { HeraBurstEvent, HeraClaimedBurst } from "./burst-window/types.js"
import type { HeraAmbientPolicy, HeraAmbientTrust, HeraClaimedProposal } from "./permit/types.js"

/** A source event in the window's terms, with the trust its consumer read for the scope. */
export interface AmbientEvent extends HeraBurstEvent {
  readonly trust: HeraAmbientTrust
}

/**
 * Turns one source's raw delivery into an ambient event. It owns the trust reading: only it knows
 * what makes a scope external on its source, and it answers `external` when it cannot tell.
 */
export interface AmbientConsumer<Raw, E = never, R = never> {
  /** `null` for a delivery that is not ambient input, such as the agent's own post. */
  readonly normalise: (raw: Raw) => Effect.Effect<AmbientEvent | null, E, R>
}

/**
 * Builds what the decider and responder may see of a burst. It owns privacy: what `trust` forbids is
 * left out here, before any model call, never asked of a prompt.
 */
export interface AmbientContextualiser<Context, E = never, R = never> {
  readonly contextualise: (burst: HeraClaimedBurst, trust: HeraAmbientTrust) => Effect.Effect<Context, E, R>
}

/** What a burst gets: silence, a short reply, or a proposal of confirmed work. */
export type AmbientDecision<Action> =
  /** `wouldHave` is what the scope would have got at a higher posture, for a shadow report. */
  | { readonly tier: 0; readonly wouldHave: Action | null }
  | { readonly tier: 1 | 2; readonly action: Action }

/** Tier 0: the cheap gate every burst passes. It scores the context against the policy's floors. */
export interface AmbientDecider<Context, Action, E = never, R = never> {
  readonly decide: (context: Context, policy: HeraAmbientPolicy) => Effect.Effect<AmbientDecision<Action>, E, R>
}

/** The two tiers above the gate. */
export interface AmbientEscalator<Context, Action, Reply, E = never, R = never> {
  /** Tier 1: a short, bounded turn that answers or words a proposal. It changes nothing itself. */
  readonly respond: (context: Context, action: Action) => Effect.Effect<Reply, E, R>
  /**
   * Tier 2: the confirmed work. It takes a claimed proposal, so it has no input to run on until
   * someone confirms, and should use the claim's `id` as its idempotency key.
   */
  readonly dispatch: (claimed: HeraClaimedProposal) => Effect.Effect<{ readonly receipt: string }, E, R>
}
