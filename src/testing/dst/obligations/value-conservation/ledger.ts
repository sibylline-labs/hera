import type { DoStorage } from "../../storage.js";
import { FUNDING, GENESIS_USD, type Line, type Posting, USD, WALLET_AVAILABLE } from "./model.js";

/** The double-entry book of one node, over its durable storage. */
export interface Ledger {
  /** Applies `lines` once per `key`; `false` when the key was already applied. */
  readonly post: (key: string, lines: ReadonlyArray<Line>) => boolean;
  /** A key no earlier posting used: what a book with no reconcile key has to offer. */
  readonly fresh: (base: string) => string;
  readonly postings: () => ReadonlyArray<Posting>;
  /** Credits less debits: what the book owes on a liability account. */
  readonly balance: (account: string, currency: string) => number;
  readonly meta: <T>(kind: string, id: string) => T | undefined;
  readonly setMeta: (kind: string, id: string, value: unknown) => void;
  readonly metas: <T>(kind: string) => ReadonlyArray<readonly [id: string, value: T]>;
}

const POSTING = "posting:";

export const debit = (account: string, amount: number, currency: string): Line => ({ account, side: "debit", amount, currency });
export const credit = (account: string, amount: number, currency: string): Line => ({ account, side: "credit", amount, currency });

export function makeLedger(storage: DoStorage): Ledger {
  const post = (key: string, lines: ReadonlyArray<Line>): boolean => {
    if (storage.get(`${POSTING}${key}`) !== undefined) return false;
    storage.put(`${POSTING}${key}`, { key, lines } satisfies Posting);
    return true;
  };
  const postings = () => storage.list<Posting>(POSTING).map(([, posting]) => posting);
  const ledger: Ledger = {
    post,
    fresh: (base) => {
      const next = (storage.get<number>("fresh") ?? 0) + 1;
      storage.put("fresh", next);
      return `${base}#${next}`;
    },
    postings,
    balance: (account, currency) =>
      postings().reduce(
        (sum, { lines }) =>
          lines.reduce((inner, line) => (line.account !== account || line.currency !== currency ? inner : inner + (line.side === "credit" ? line.amount : -line.amount)), sum),
        0,
      ),
    meta: <T>(kind: string, id: string) => storage.get<T>(`meta:${kind}:${id}`),
    setMeta: (kind, id, value) => storage.put(`meta:${kind}:${id}`, value),
    metas: <T>(kind: string) => storage.list<T>(`meta:${kind}:`).map(([key, value]) => [key.slice(`meta:${kind}:`.length), value] as const),
  };
  return ledger;
}

/** The opening balance, posted when the node first boots and again, harmlessly, after each crash. */
export function openBook(storage: DoStorage): void {
  const key = `${POSTING}genesis`;
  if (storage.get(key) === undefined) {
    storage.put(key, { key: "genesis", lines: [debit(FUNDING, GENESIS_USD, USD), credit(WALLET_AVAILABLE, GENESIS_USD, USD)] } satisfies Posting);
  }
}
