import type { DoStorage } from "../../storage.js";
import type { RailAttempt } from "./model.js";

/** The actor's durable turn fence: one turn counter and one done mark per intent. */
export interface StepStore {
  /** Starts a turn and makes it the intent's current one. */
  readonly claimTurn: (intent: string) => number;
  readonly currentTurn: (intent: string) => number;
  readonly isDone: (intent: string) => boolean;
  readonly markDone: (intent: string) => void;
}

export function makeStepStore(storage: DoStorage): StepStore {
  const currentTurn = (intent: string): number => storage.get<number>(`turn:${intent}`) ?? 0;
  return {
    claimTurn: (intent) => {
      const turn = currentTurn(intent) + 1;
      storage.put(`turn:${intent}`, turn);
      return turn;
    },
    currentTurn,
    isDone: (intent) => storage.get<boolean>(`done:${intent}`) === true,
    markDone: (intent) => storage.put(`done:${intent}`, true),
  };
}

const ATTEMPTS = "att:";

export const railAttempts = (storage: DoStorage): ReadonlyArray<RailAttempt> =>
  storage.list<RailAttempt>(ATTEMPTS).map(([, attempt]) => attempt);

/** The rail's POST. A keyed POST for an intent it already applied is answered and not applied again. */
export function postRail(storage: DoStorage, intent: string, turn: number, currentTurn: number, keyed: boolean): boolean {
  const seen = railAttempts(storage);
  const applied = !(keyed && seen.some((attempt) => attempt.intent === intent && attempt.applied));
  storage.put(`${ATTEMPTS}${String(seen.length).padStart(6, "0")}`, { intent, turn, currentTurn, applied } satisfies RailAttempt);
  return applied;
}
