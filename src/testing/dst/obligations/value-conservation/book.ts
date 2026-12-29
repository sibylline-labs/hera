import type { CardIssuerEvent } from "../../twins/card-issuer.js";
import type { MoneyRailEvent, MoneyRailTwin } from "../../twins/money-rail.js";
import { allocate } from "./allocate.js";
import { credit, debit, type Ledger } from "./ledger.js";
import {
  type AuthMeta,
  FUNDING,
  type FundMeta,
  FX,
  type LedgerBugs,
  MERCHANT,
  PAYOUT,
  type PayMeta,
  USD,
  WALLET_AVAILABLE,
  WALLET_HELD,
} from "./model.js";

/** Applies what a third party reports to the ledger, once per reconcile key. */
export interface Book {
  readonly ledger: Ledger;
  readonly bugs: LedgerBugs;
  readonly nowMs: () => number;
}

/** Reclassifies `amount` from available to held: the hold on a spend or a payout. */
export const holdLines = (amount: number) => [debit(WALLET_AVAILABLE, amount, USD), credit(WALLET_HELD, amount, USD)];
export const releaseLines = (amount: number) => [debit(WALLET_HELD, amount, USD), credit(WALLET_AVAILABLE, amount, USD)];

/** The card network's word on an authorization the ledger holds funds for. */
export function applyCardEvent({ ledger, bugs }: Book, event: CardIssuerEvent): void {
  const auth = ledger.meta<AuthMeta>("auth", event.authorizationId);
  if (auth === undefined) return;
  if (event.type === "authorization.reversed") {
    if (bugs.keepsTimedOutHolds && event.reason === "response-timeout") return;
    if (!bugs.doubleRelease && auth.state !== "held") return;
    if (!ledger.post(bugs.doubleRelease ? ledger.fresh(`release:${event.id}`) : `close:${event.authorizationId}`, releaseLines(auth.amount))) return;
    ledger.setMeta("auth", event.authorizationId, { ...auth, state: "closed" });
    return;
  }
  if (!bugs.clearingKeyedByEvent && auth.state !== "held") return;
  const captured = event.amount.amount;
  const shares = allocate(captured, auth.legs.map(({ weight }) => weight), bugs.rounding);
  const key = bugs.clearingKeyedByEvent ? `clearing:${event.id}` : `close:${event.authorizationId}`;
  const paid = auth.legs.map(({ merchant }, index) => credit(`${MERCHANT}${merchant}`, shares[index]!, USD)).filter(({ amount }) => amount > 0);
  const rest = auth.amount - captured;
  const lines = [debit(WALLET_HELD, captured, USD), ...paid, ...(rest > 0 ? releaseLines(rest) : [])];
  if (!ledger.post(key, lines)) return;
  ledger.setMeta("auth", event.authorizationId, { ...auth, state: "closed" });
}

/** The rail's word on a deposit the wallet waits for, or a payout it reserved funds for. */
export function applyRailEvent({ ledger }: Book, rail: MoneyRailTwin, event: MoneyRailEvent): void {
  if (event.status !== "settled") return;
  const fund = ledger.meta<FundMeta>("fund", event.transferId);
  if (fund !== undefined) {
    ledger.post(`fund:${event.transferId}`, [debit(FUNDING, fund.amount, USD), credit(WALLET_AVAILABLE, fund.amount, USD)]);
    return;
  }
  const payId = ledger.meta<string>("transfer-of", event.transferId);
  const pay = payId === undefined ? undefined : ledger.meta<PayMeta>("pay", payId);
  const delivers = rail.transfer(event.transferId)?.delivers;
  if (payId === undefined || pay === undefined || pay.state !== "reserved" || delivers === undefined) return;
  const lines = [
    debit(WALLET_HELD, pay.sell, USD),
    credit(`${FX}${USD}`, pay.sell, USD),
    debit(`${FX}${delivers.currency}`, delivers.amount, delivers.currency),
    credit(`${PAYOUT}${delivers.currency}`, delivers.amount, delivers.currency),
  ];
  if (ledger.post(`pay-close:${payId}`, lines)) ledger.setMeta("pay", payId, { ...pay, state: "paid" });
}

/** Returns a payout's reserved funds when it will not happen; a payout that is no longer reserved is left alone. */
export function releasePay({ ledger }: Book, payId: string): void {
  const pay = ledger.meta<PayMeta>("pay", payId);
  if (pay === undefined || pay.state !== "reserved") return;
  if (ledger.post(`pay-close:${payId}`, releaseLines(pay.sell))) ledger.setMeta("pay", payId, { ...pay, state: "released" });
}
