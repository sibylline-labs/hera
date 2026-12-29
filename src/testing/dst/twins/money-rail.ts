import { convert, isQuoted } from "./fx.js";
import { canonical, isPayable, makeTwinDraws, type Money, type TwinDelay, type TwinOptions } from "./shared.js";
import { bookTransfer, type Timeline } from "./transfer-timeline.js";
import { makeTwinOutbox, type TwinWebhooks } from "./webhooks.js";

export type MoneyRailFault =
  /** One webhook of the transfer comes hours late. */
  | "delayed-webhook"
  /** The last two webhooks of the transfer change places. */
  | "reordered-webhook"
  /** One webhook comes twice with the same event id. */
  | "duplicate-webhook"
  /** The money comes back, before settlement or after it. */
  | "return"
  /** A quote lives for milliseconds, not seconds. */
  | "short-quote"
  /** The caller gets no answer. The transfer may exist or not. */
  | "no-answer";

export type Rail = "ach" | "virtual-account" | "usdc";

export interface TransferInput {
  /** Names the caller's intent: a repeat answers the first transfer. Without one, every call makes a new transfer. */
  readonly idempotencyKey?: string | undefined;
  readonly rail: Rail;
  /** `debit` pulls from the account, `credit` pays into it. */
  readonly direction: "debit" | "credit";
  readonly account: string;
  readonly amount: Money;
  /** Converts at a quote whose `sell` is this amount. */
  readonly quoteId?: string | undefined;
}

export interface Quote {
  readonly id: string;
  readonly sell: Money;
  readonly buy: Money;
  /** The quote is refused at this instant and after it. */
  readonly expiresAtMs: number;
}

export type TransferStatus = "created" | "processing" | "settled" | "returned";

export interface Transfer extends Omit<TransferInput, "quoteId"> {
  readonly id: string;
  /** What reaches the other side: the quote's `buy`, or `amount` without one. */
  readonly delivers: Money;
  readonly quoteId?: string | undefined;
  readonly status: TransferStatus;
  /** Why the money came back: an ACH return code, or the rail's own word. */
  readonly returnCode?: string | undefined;
}

export interface MoneyRailEvent {
  readonly type: "transfer.updated";
  readonly id: string;
  readonly transferId: string;
  /** 1, 2, 3 within one transfer, in the order things happened. Deliveries may come in another order. */
  readonly sequence: number;
  readonly status: Exclude<TransferStatus, "created">;
  readonly amount: Money;
  readonly returnCode?: string | undefined;
  readonly occurredAtMs: number;
}

export type TransferRefusal = "invalid-amount" | "quote-unknown" | "quote-expired" | "quote-used" | "quote-mismatch" | "idempotency-key-reused";

export type TransferAnswer =
  | { readonly status: "accepted"; readonly transfer: Transfer }
  | { readonly status: "refused"; readonly code: TransferRefusal }
  /** Look the transfer up with `findTransfer` before you try again. */
  | { readonly status: "no-answer" };

export type QuoteAnswer =
  | { readonly status: "quoted"; readonly quote: Quote }
  | { readonly status: "refused"; readonly code: "invalid-amount" | "unsupported-pair" };

export interface MoneyRailTwinOptions extends TwinOptions<MoneyRailFault> {
  readonly timing?: {
    /** From one status to the next. Defaults: `ach` 4 to 72 hours, `virtual-account` 1 to 60 minutes, `usdc` 1 to 60 seconds. */
    readonly stepMs?: Readonly<Partial<Record<Rail, TwinDelay>>> | undefined;
    /** From a status to its webhook. Default 10 ms to 2 s. */
    readonly webhookLatencyMs?: TwinDelay | undefined;
    /** How long a quote holds. Default 30 s. */
    readonly quoteTtlMs?: number | undefined;
  } | undefined;
}

export interface MoneyRailTwin {
  /** The price of `sell` in `buyCurrency`, each time a new quote. */
  readonly quote: (input: { readonly id: string; readonly sell: Money; readonly buyCurrency: string }) => QuoteAnswer;
  readonly createTransfer: (input: TransferInput) => TransferAnswer;
  /** Someone outside pays into a virtual account: no caller and no answer, only webhooks. */
  readonly receiveDeposit: (deposit: { readonly id: string; readonly account: string; readonly amount: Money }) => void;
  readonly transfer: (id: string) => Transfer | undefined;
  /** The transfer made under a key: how a caller settles a `no-answer`. */
  readonly findTransfer: (idempotencyKey: string) => Transfer | undefined;
  readonly transfers: () => ReadonlyArray<Transfer>;
  readonly webhooks: TwinWebhooks<MoneyRailEvent>;
}

interface TransferRow {
  readonly body: string;
  readonly transfer: Omit<Transfer, "status" | "returnCode">;
  readonly timeline: Timeline;
}

const REFUSED = (code: TransferRefusal): TransferAnswer => ({ status: "refused", code });

/** A rail that moves money: bank debits and credits, virtual accounts and stablecoin transfers. */
export function makeMoneyRailTwin(options: MoneyRailTwinOptions): MoneyRailTwin {
  const { storage, now, timing } = options;
  const draws = makeTwinDraws(options);
  const outbox = makeTwinOutbox<MoneyRailEvent>(storage, "rail", now);
  const keyOf = (id: string) => `rail:transfer:${id}`;
  const quoteKey = (id: string) => `rail:quote:${id}`;
  const count = (key: string): number => {
    const next = (storage.get<number>(key) ?? 0) + 1;
    storage.put(key, next);
    return next;
  };

  const read = (id: string): Transfer | undefined => {
    const row = storage.get<TransferRow>(keyOf(id));
    if (row === undefined) return undefined;
    const last = row.timeline.filter(({ occurredAtMs }) => occurredAtMs <= now()).at(-1);
    return { ...row.transfer, status: last?.status ?? "created", ...(last?.returnCode === undefined ? {} : { returnCode: last.returnCode }) };
  };
  const start = (id: string, input: TransferInput, delivers: Money): void => {
    const timeline = bookTransfer({ id, input, draws, outbox, now: now(), timing });
    storage.put(keyOf(id), { body: canonical(input), transfer: { ...input, id, delivers }, timeline } satisfies TransferRow);
  };

  /** Makes the transfer, or says why the rail will not. */
  const accept = (id: string, input: TransferInput): TransferRefusal | undefined => {
    const known = storage.get<TransferRow>(keyOf(id));
    if (known !== undefined) return known.body === canonical(input) ? undefined : "idempotency-key-reused";
    if (!isPayable(input.amount)) return "invalid-amount";
    if (input.quoteId === undefined) {
      start(id, input, input.amount);
      return undefined;
    }
    const held = storage.get<{ readonly quote: Quote; readonly usedBy?: string }>(quoteKey(input.quoteId));
    if (held === undefined) return "quote-unknown";
    if (held.usedBy !== undefined) return "quote-used";
    if (now() >= held.quote.expiresAtMs) return "quote-expired";
    if (canonical(held.quote.sell) !== canonical(input.amount)) return "quote-mismatch";
    storage.put(quoteKey(input.quoteId), { ...held, usedBy: id });
    start(id, input, held.quote.buy);
    return undefined;
  };

  return {
    quote: ({ id, sell, buyCurrency }) => {
      if (!isPayable(sell)) return { status: "refused", code: "invalid-amount" };
      if (!isQuoted(sell.currency) || !isQuoted(buyCurrency)) return { status: "refused", code: "unsupported-pair" };
      const quoteId = `quote_${id}_${count(`rail:quotes:${id}`)}`;
      const draw = draws.random("quote", quoteId);
      const buy = convert(sell, buyCurrency, draw.int(5, 80));
      if (!isPayable(buy)) return { status: "refused", code: "invalid-amount" };
      const ttlMs = draws.strikes("short-quote", quoteId) ? draw.int(1, 20) : (timing?.quoteTtlMs ?? 30_000);
      const quote: Quote = { id: quoteId, sell, buy, expiresAtMs: now() + ttlMs };
      storage.put(quoteKey(quoteId), { quote });
      return { status: "quoted", quote };
    },
    createTransfer: (input) => {
      const id = input.idempotencyKey === undefined ? `tr_unkeyed_${count("rail:unkeyed")}` : `tr_key_${input.idempotencyKey}`;
      const attempt = `${id}#${count(`rail:attempts:${id}`)}`;
      const lost = draws.strikes("no-answer", attempt);
      if (lost && draws.random("lost-before", attempt).chance(0.5)) return { status: "no-answer" };
      const refusal = accept(id, input);
      if (lost) return { status: "no-answer" };
      return refusal === undefined ? { status: "accepted", transfer: read(id)! } : REFUSED(refusal);
    },
    receiveDeposit: ({ id, account, amount }) => {
      if (!isPayable(amount)) throw new Error(`MoneyRailTwin: deposit ${id} needs a whole, positive amount, got ${amount.amount}`);
      const transferId = `dep_${id}`;
      if (storage.get(keyOf(transferId)) === undefined) start(transferId, { rail: "virtual-account", direction: "credit", account, amount }, amount);
    },
    transfer: read,
    findTransfer: (idempotencyKey) => read(`tr_key_${idempotencyKey}`),
    transfers: () => storage.list<TransferRow>(keyOf("")).map(([, row]) => read(row.transfer.id)!),
    webhooks: { due: outbox.due, acknowledge: outbox.acknowledge, nextDueAtMs: outbox.nextDueAtMs },
  };
}
