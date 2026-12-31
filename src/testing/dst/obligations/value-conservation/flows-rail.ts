import { makeMoneyRailTwin, type MoneyRailTwin, type QuoteAnswer, type TransferAnswer } from "../../twins/money-rail.js";
import type { DstContext, DstSuspend } from "../../types.js";
import { applyRailEvent, type Book, holdLines, releasePay } from "./book.js";
import { drain } from "../shared/drain.js";
import { type FundMeta, type PayMeta, USD, usd, WALLET_AVAILABLE, type ValueConservationEnv, type ValueConservationMessage } from "./model.js";

type Answer = Generator<DstSuspend, string, unknown>;

/** Return is off: a returned deposit after a spend needs a receivable account the ledger does not define. */
export const railTwin = ({ peer }: DstContext<undefined>, seed: number, env: ValueConservationEnv): MoneyRailTwin =>
  makeMoneyRailTwin({ storage: peer("rail").storage, seed, now: env.now, faults: { return: 0 } });

const follow = (book: Book, rail: MoneyRailTwin, env: ValueConservationEnv) =>
  drain(rail.webhooks, env.now, (event) => applyRailEvent(book, rail, event));

/** Someone pays into the wallet's virtual account; the wallet is credited when the rail says it settled. */
export function* fund(context: DstContext<undefined>, book: Book, env: ValueConservationEnv, message: Extract<ValueConservationMessage, { op: "fund" }>): Answer {
  const rail = railTwin(context, message.twinSeed, env);
  // Booked first, so a webhook that arrives before this step ends names a deposit the ledger knows.
  book.ledger.setMeta("fund", `dep_${message.id}`, { amount: message.amount } satisfies FundMeta);
  yield;
  rail.receiveDeposit({ id: message.id, account: "wallet", amount: usd(message.amount) });
  yield* follow(book, rail, env);
  return "funded";
}

/**
 * Push-to-Pay: reserve the dollars, quote, send one keyed transfer, and settle or release. A send that
 * gets no answer is never sent again: the rail is asked whether the transfer exists (`maxRetries: 0`).
 */
export function* pay(context: DstContext<undefined>, book: Book, env: ValueConservationEnv, message: Extract<ValueConservationMessage, { op: "pay" }>): Answer {
  const { ledger, bugs } = book;
  const rail = railTwin(context, message.twinSeed, env);
  const key = `ptp_${message.id}`;
  if (ledger.meta<PayMeta>("pay", message.id) === undefined) {
    const funded = ledger.balance(WALLET_AVAILABLE, USD) >= message.amount;
    const state = funded && ledger.post(`reserve:${message.id}`, holdLines(message.amount)) ? "reserved" : "declined";
    ledger.setMeta("pay", message.id, { state, sell: message.amount, currency: message.currency, heldAtMs: env.now() } satisfies PayMeta);
    ledger.setMeta("transfer-of", `tr_key_${key}`, message.id);
  }
  yield;
  const quote = () => rail.quote({ id: message.id, sell: usd(message.amount), buyCurrency: message.currency });
  const quoted = quote();
  yield;
  if (ledger.meta<PayMeta>("pay", message.id)?.state !== "reserved") return "not-reserved";
  if (quoted.status !== "quoted") {
    releasePay(book, message.id);
    return "refused";
  }
  const rails = message.currency === "USDC" ? "usdc" : "virtual-account";
  const send = (offer: QuoteAnswer): TransferAnswer =>
    offer.status !== "quoted"
      ? { status: "refused", code: "quote-unknown" }
      : rail.createTransfer({
          idempotencyKey: bugs.unkeyedTransfer ? undefined : key,
          rail: rails,
          direction: "credit",
          account: `payee_${message.id}`,
          amount: offer.quote.sell,
          quoteId: offer.quote.id,
        });
  // Checked and sent in one slice: a copy that finds the reservation released never sends.
  let answer: TransferAnswer | undefined = rail.findTransfer(key) === undefined || bugs.unkeyedTransfer ? send(quoted) : undefined;
  if (answer?.status === "accepted" && bugs.unkeyedTransfer) ledger.setMeta("transfer-of", answer.transfer.id, message.id);
  yield;
  while (bugs.unkeyedTransfer && answer?.status === "no-answer") {
    answer = send(quote());
    if (answer.status === "accepted") ledger.setMeta("transfer-of", answer.transfer.id, message.id);
    yield;
  }
  // Release only while the rail holds nothing under the key: another copy may have sent since this one asked.
  if (answer !== undefined && answer.status !== "accepted" && rail.findTransfer(key) === undefined) releasePay(book, message.id);
  yield* follow(book, rail, env);
  return ledger.meta<PayMeta>("pay", message.id)!.state;
}
