import type {
  HeraAmbientBackoff,
  HeraAmbientFeedback,
  HeraAmbientFloors,
  HeraAmbientPostKind,
  HeraAmbientRange,
} from "./types.js"

/** The default bounds and steps: one bad post costs several good ones. */
export const AMBIENT_BACKOFF_DEFAULTS: HeraAmbientBackoff = {
  bounds: {
    replyFloor: { min: 0.75, max: 0.98 },
    workFloor: { min: 0.8, max: 0.98 },
    dailyUninvitedBudget: { min: 0, max: 10 },
  },
  steps: {
    positive: { floor: -0.01, budget: 0 },
    negative: { floor: 0.07, budget: -1 },
    ignored: { floor: 0.05, budget: -1 },
  },
}

/** `value` inside `range`, rounded so repeated steps do not drift. */
export function clampTo(range: HeraAmbientRange, value: number): number {
  const rounded = Math.round(value * 10_000) / 10_000
  return Math.min(range.max, Math.max(range.min, rounded))
}

/**
 * The scope's numbers after one feedback. Pure. Any post moves the reply floor and the uninvited
 * budget; a proposal of either kind, or autonomous work, also moves the work floor.
 */
export function calibrateFloors(
  floors: HeraAmbientFloors,
  feedback: HeraAmbientFeedback,
  kind: HeraAmbientPostKind,
  backoff: HeraAmbientBackoff = AMBIENT_BACKOFF_DEFAULTS
): HeraAmbientFloors {
  const { bounds } = backoff
  const step = backoff.steps[feedback]
  return {
    replyFloor: clampTo(bounds.replyFloor, floors.replyFloor + step.floor),
    workFloor:
      kind === "uninvited" || kind === "invited_reply"
        ? floors.workFloor
        : clampTo(bounds.workFloor, floors.workFloor + step.floor),
    dailyUninvitedBudget: clampTo(bounds.dailyUninvitedBudget, floors.dailyUninvitedBudget + step.budget),
  }
}
