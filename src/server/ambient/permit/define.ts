import { numberBetween, tablePrefix, wholeNumber } from "../options.js"
import { AMBIENT_BACKOFF_DEFAULTS } from "./calibrate.js"
import { expirePosts, markPosted, readNextExpiryAt, releasePost, reservePost } from "./posts.js"
import { claimProposal, readProposalStatus, settleProposal } from "./proposals.js"
import { type PermitContext, permitMigration, permitTables } from "./schema.js"
import { muteScope, readPolicy, recordFeedback, setPosture } from "./scopes.js"
import type { HeraAmbientBackoff, HeraAmbientPermitDefinition, HeraAmbientPermitOptions } from "./types.js"

const FLOOR_DEFAULTS = { replyFloor: 0.78, workFloor: 0.8, dailyUninvitedBudget: 2, dailyProposalBudget: 5 }

/** The bounds and steps, refused when a floor leaves `[0, 1]` or a step points the wrong way. */
function resolveBackoff(options: HeraAmbientPermitOptions): HeraAmbientBackoff {
  const bounds = { ...AMBIENT_BACKOFF_DEFAULTS.bounds, ...options.bounds }
  const steps = { ...AMBIENT_BACKOFF_DEFAULTS.steps, ...options.steps }
  for (const name of ["replyFloor", "workFloor"] as const) {
    numberBetween(`bounds.${name}.min`, bounds[name].min, 0, 1)
    numberBetween(`bounds.${name}.max`, bounds[name].max, bounds[name].min, 1)
  }
  wholeNumber("bounds.dailyUninvitedBudget.min", bounds.dailyUninvitedBudget.min, 0)
  wholeNumber("bounds.dailyUninvitedBudget.max", bounds.dailyUninvitedBudget.max, bounds.dailyUninvitedBudget.min)
  numberBetween("steps.positive.floor", steps.positive.floor, -1, 0)
  wholeNumber("steps.positive.budget", steps.positive.budget, 0)
  for (const name of ["negative", "ignored"] as const) {
    numberBetween(`steps.${name}.floor`, steps[name].floor, 0, 1)
    wholeNumber(`steps.${name}.budget`, -steps[name].budget, 0)
  }
  return { bounds, steps }
}

function resolveDefaults(
  options: HeraAmbientPermitOptions,
  { bounds }: HeraAmbientBackoff
): PermitContext["defaults"] {
  const defaults = { ...FLOOR_DEFAULTS, ...options.defaults }
  for (const name of ["replyFloor", "workFloor", "dailyUninvitedBudget"] as const) {
    numberBetween(`defaults.${name}`, defaults[name], bounds[name].min, bounds[name].max)
  }
  wholeNumber("defaults.dailyUninvitedBudget", defaults.dailyUninvitedBudget, 0)
  wholeNumber("defaults.dailyProposalBudget", defaults.dailyProposalBudget, 0)
  return defaults
}

/**
 * Declares a progressive-trust permit over the calling object's SQLite. Throws
 * `HeraAmbientConfigError` on an option out of range; does no I/O.
 *
 * Invariants:
 *  - A scope with no stored posture, or one this version does not know, is `shadow`.
 *  - A scope that is not `internal` is `shadow` whatever it stores: nothing is reserved or confirmed there.
 *  - `reserve` reads the posture and the day's spend in the transaction that records the post, so a
 *    mute or a spent budget committed before it always refuses a post nobody asked for.
 *  - An invited post passes any posture and is in neither daily count.
 *  - A proposal has at most one live claim. A lapsed claim may be taken over, and its first holder
 *    can then neither settle nor re-open it.
 *  - Floors and the uninvited budget never leave their bounds, and one post moves them once.
 *  - A proposal's payload is deleted when it settles, or by `expire` after `proposalTtlMs`.
 */
export function defineAmbientPermit(options: HeraAmbientPermitOptions = {}): HeraAmbientPermitDefinition {
  const prefix = tablePrefix(options.tablePrefix ?? "ambient_permit")
  const backoff = resolveBackoff(options)
  const permit: PermitContext = {
    ...permitTables(prefix),
    defaults: resolveDefaults(options, backoff),
    backoff,
    leaseMs: wholeNumber("leaseMs", options.leaseMs ?? 90_000, 1),
    proposalTtlMs: wholeNumber("proposalTtlMs", options.proposalTtlMs ?? 604_800_000, 1),
  }
  return Object.freeze<HeraAmbientPermitDefinition>({
    migration: (version) => permitMigration(prefix, permit, version),
    policy: (db, scope, now) => readPolicy(permit, db, scope, now),
    setPosture: (tx, change, now) => setPosture(permit, tx, change, now),
    mute: (tx, scope, now) => muteScope(permit, tx, scope, now),
    reserve: (tx, request, now) => reservePost(permit, tx, request, now),
    markPosted: (tx, id, ref) => markPosted(permit, tx, id, ref),
    release: (tx, id) => releasePost(permit, tx, id),
    claimProposal: (tx, post, now) => claimProposal(permit, tx, post, now),
    proposalStatus: (db, post, now) => readProposalStatus(permit, db, post, now),
    settleProposal: (tx, claimed, outcome) => settleProposal(permit, tx, claimed, outcome),
    recordFeedback: (tx, post, feedback, now) => recordFeedback(permit, tx, post, feedback, now),
    expire: (tx, now) => expirePosts(permit, tx, now),
    nextExpiryAt: (db) => readNextExpiryAt(permit, db),
  })
}
