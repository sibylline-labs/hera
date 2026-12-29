/** `hardened-fence` is the actor as it should be; each other mode switches off a defence. */
export type ActorTurnFencingMode = "hardened-fence" | "input-gate-reentry-bug" | "unkeyed-rail-bug";

/** The defences a mode removes. */
export interface FencingBugs {
  /** A turn does not ask, after its model call, whether it is still the intent's current turn. */
  readonly noFence: boolean;
  /** The rail mutation carries no idempotency key, so the rail applies each POST it receives. */
  readonly unkeyedRail: boolean;
}

export const NO_BUGS: FencingBugs = { noFence: false, unkeyedRail: false };

export const MODE_BUGS: Readonly<Record<ActorTurnFencingMode, FencingBugs>> = {
  "hardened-fence": NO_BUGS,
  "input-gate-reentry-bug": { noFence: true, unkeyedRail: true },
  "unkeyed-rail-bug": { ...NO_BUGS, unkeyedRail: true },
};

/** A wake for one logical intent: an HTTP request or a queue delivery, the same intent may arrive many times. */
export interface WakeMessage {
  readonly op: "wake";
  readonly intent: string;
  readonly amount: number;
  readonly source: "http" | "queue";
}

export type ActorTurnFencingMessage = WakeMessage;

/** One POST the rail received: whether it was applied, and the turn that sent it against the intent's turn when it landed. */
export interface RailAttempt {
  readonly intent: string;
  readonly turn: number;
  readonly currentTurn: number;
  readonly applied: boolean;
}
