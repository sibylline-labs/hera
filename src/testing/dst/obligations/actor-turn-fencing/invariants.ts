import type { DstCheck } from "../../types.js";
import type { ActorTurnFencingMessage } from "./model.js";
import { railAttempts } from "./store.js";

type Check = DstCheck<ActorTurnFencingMessage, undefined, string>;

const appliedByIntent = (attempts: ReturnType<typeof railAttempts>): Map<string, number> => {
  const counts = new Map<string, number>();
  for (const attempt of attempts) if (attempt.applied) counts.set(attempt.intent, (counts.get(attempt.intent) ?? 0) + 1);
  return counts;
};

/** The rail applied at most one mutation for each logical intent. */
const atMostOneMutationPerIntent: Check = ({ node }) => {
  for (const [intent, count] of appliedByIntent(railAttempts(node("rail").storage))) {
    if (count > 1) return `the rail applied ${count} mutations for intent ${intent}`;
  }
  return true;
};

/** A turn that another turn has overtaken never reaches the rail. */
const noStaleTurnReachesRail: Check = ({ node }) => {
  for (const attempt of railAttempts(node("rail").storage)) {
    if (attempt.turn !== attempt.currentTurn) return `turn ${attempt.turn} of intent ${attempt.intent} posted after turn ${attempt.currentTurn} took over`;
  }
  return true;
};

export const checks: Readonly<Record<string, Check>> = {
  "at-most-one-mutation-per-intent": atMostOneMutationPerIntent,
  "no-stale-turn-reaches-rail": noStaleTurnReachesRail,
};

/** Every intent a wake answered as done has exactly one applied mutation behind it. */
const doneMeansOneMutation: Check = ({ node, replies }) => {
  const counts = appliedByIntent(railAttempts(node("rail").storage));
  for (const reply of replies) {
    if (reply.status !== "ok" || reply.value !== "done") continue;
    const count = counts.get(reply.message.intent) ?? 0;
    if (count !== 1) return `intent ${reply.message.intent} was answered done with ${count} applied mutations`;
  }
  return true;
};

export const settledChecks: Readonly<Record<string, Check>> = { "done-means-one-mutation": doneMeansOneMutation };
