import type { Money } from "../../twins/shared.js";

/** `hardened-ledger` is the ledger as it should be; each other mode plants one class of bug. */
export type ValueConservationMode = "hardened-ledger" | "rounding-bug" | "double-release-bug" | "missing-reconcile-key-bug";

/** The defects a mode switches on. */
export interface LedgerBugs {
  /** A capture is split across merchants with `Math.round` per share, so the shares need not add up to it. */
  readonly rounding: boolean;
  /** A reversal releases a hold without asking whether it still stands, and each application posts. */
  readonly doubleRelease: boolean;
  /** A clearing is deduped on its event id, not on its `clearingRef`, so a second presentment of one clearing captures again. */
  readonly clearingKeyedByEvent: boolean;
  /** A transfer goes out with no idempotency key and is sent again on no answer. */
  readonly unkeyedTransfer: boolean;
  /** A reversal that follows a missed decision is ignored, so the hold stays. Not in any mode: the suite's own tests plant it. */
  readonly keepsTimedOutHolds: boolean;
}

export const NO_BUGS: LedgerBugs = { rounding: false, doubleRelease: false, clearingKeyedByEvent: false, unkeyedTransfer: false, keepsTimedOutHolds: false };

export const MODE_BUGS: Readonly<Record<ValueConservationMode, LedgerBugs>> = {
  "hardened-ledger": NO_BUGS,
  "rounding-bug": { ...NO_BUGS, rounding: true },
  "double-release-bug": { ...NO_BUGS, doubleRelease: true },
  "missing-reconcile-key-bug": { ...NO_BUGS, clearingKeyedByEvent: true, unkeyedTransfer: true },
};

/** One side of a posting, in the minor units of `currency`. */
export interface Line {
  readonly account: string;
  readonly side: "debit" | "credit";
  readonly amount: number;
  readonly currency: string;
}

/** A balanced set of lines, applied once per `key` (its reconcile key). */
export interface Posting {
  readonly key: string;
  readonly lines: ReadonlyArray<Line>;
}

export const WALLET_AVAILABLE = "wallet:available";
export const WALLET_HELD = "wallet:held";
export const FUNDING = "ext:funding";
export const MERCHANT = "merchant:";
export const PAYOUT = "payout:";
export const FX = "fx:";

/** What the wallet holds before any message: a posting made when the main node first boots. */
export const GENESIS_USD = 100_000;
/** A hold older than this, in virtual time, is orphaned: a card clearing or void is due within 72 hours. */
export const HOLD_TTL_MS = 96 * 3_600_000;
export const USD = "USD";

export const usd = (amount: number): Money => ({ amount, currency: USD });

/** A card authorization the program holds funds for. `legs` weigh how a capture is split across merchants. */
export interface AuthMeta {
  readonly state: "pending" | "held" | "declined" | "closed";
  readonly amount: number;
  readonly legs: ReadonlyArray<{ readonly merchant: string; readonly weight: number }>;
  readonly heldAtMs?: number | undefined;
}

/** A Push-to-Pay payout: `sell` dollars reserved, then paid out in `currency`, or released. */
export interface PayMeta {
  readonly state: "declined" | "reserved" | "paid" | "released";
  readonly sell: number;
  readonly currency: string;
  readonly heldAtMs?: number | undefined;
}

export interface FundMeta {
  readonly amount: number;
}

export type ValueConservationMessage =
  | { readonly op: "fund"; readonly id: string; readonly amount: number; readonly twinSeed: number }
  | { readonly op: "spend"; readonly id: string; readonly amount: number; readonly twinSeed: number }
  | { readonly op: "errand"; readonly id: string; readonly legs: ReadonlyArray<ErrandLeg>; readonly twinSeed: number }
  | { readonly op: "pay"; readonly id: string; readonly amount: number; readonly currency: "EUR" | "GBP" | "USDC"; readonly twinSeed: number };

export interface ErrandLeg {
  readonly merchant: string;
  readonly variantId: string;
  readonly quantity: number;
}

/** The shared per-suite environment: which bugs are on, and true virtual time. */
export interface ValueConservationEnv {
  readonly bugs: LedgerBugs;
  readonly now: () => number;
}
