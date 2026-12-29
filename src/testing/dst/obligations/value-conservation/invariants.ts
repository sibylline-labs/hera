import { makeCardIssuerTwin } from "../../twins/card-issuer.js";
import { makeMoneyRailTwin } from "../../twins/money-rail.js";
import type { DstCheck } from "../../types.js";
import { type Ledger, makeLedger } from "./ledger.js";
import { type AuthMeta, FUNDING, GENESIS_USD, HOLD_TTL_MS, MERCHANT, PAYOUT, type PayMeta, USD, WALLET_AVAILABLE, WALLET_HELD, type ValueConservationEnv, type ValueConservationMessage } from "./model.js";
import { MERCHANTS } from "./workload.js";

type Check = DstCheck<ValueConservationMessage, undefined, string>;

const ledgerOf = (node: () => { readonly storage: Parameters<typeof makeLedger>[0] }): Ledger => makeLedger(node().storage);
const sum = (values: ReadonlyArray<number>): number => values.reduce((total, value) => total + value, 0);

/** Every posting adds whole, positive minor units, and in each currency its debits equal its credits. */
const entriesBalance: Check = ({ node }) => {
  for (const { key, lines } of ledgerOf(node).postings()) {
    if (lines.some(({ amount }) => !Number.isSafeInteger(amount) || amount <= 0)) return `posting ${key} carries an amount that is not a whole, positive number of minor units`;
    const net = new Map<string, number>();
    for (const { side, amount, currency } of lines) net.set(currency, (net.get(currency) ?? 0) + (side === "debit" ? amount : -amount));
    for (const [currency, difference] of net) if (difference !== 0) return `posting ${key} is out by ${difference} ${currency}`;
  }
  return true;
};

const noNegativeBalance: Check = ({ node }) => {
  const ledger = ledgerOf(node);
  for (const account of [WALLET_AVAILABLE, WALLET_HELD]) {
    const balance = ledger.balance(account, USD);
    if (balance < 0) return `${account} is ${balance}`;
  }
  return true;
};

const noHoldPastTtl: Check = ({ node, nowMs }) => {
  const ledger = ledgerOf(node);
  const held = [
    ...ledger.metas<AuthMeta>("auth").filter(([, meta]) => meta.state === "held").map(([id, meta]) => [id, meta.heldAtMs] as const),
    ...ledger.metas<PayMeta>("pay").filter(([, meta]) => meta.state === "reserved").map(([id, meta]) => [`pay ${id}`, meta.heldAtMs] as const),
  ];
  const stale = held.find(([, heldAtMs]) => heldAtMs !== undefined && nowMs - heldAtMs > HOLD_TTL_MS);
  return stale === undefined || `${stale[0]} is still held ${Math.round((nowMs - stale[1]!) / 3_600_000)} hours after it was taken`;
};

/** What the third parties say happened, read once everything has been delivered. */
function truth(world: Parameters<Check>[0], env: ValueConservationEnv) {
  const now = env.now;
  const cleared = sum(makeCardIssuerTwin({ storage: world.node("issuer").storage, seed: 0, now }).authorizations().map(({ clearedAmount }) => clearedAmount));
  const transfers = makeMoneyRailTwin({ storage: world.node("rail").storage, seed: 0, now }).transfers().filter(({ status }) => status === "settled");
  const deposits = sum(transfers.filter(({ account }) => account === "wallet").map(({ amount }) => amount.amount));
  const payouts = transfers.filter(({ account }) => account.startsWith("payee_"));
  return { cleared, deposits, payouts };
}

export function settledChecks(env: ValueConservationEnv): Readonly<Record<string, Check>> {
  const noPhantomMoney: Check = (world) => {
    const ledger = ledgerOf(world.node);
    const { cleared, deposits, payouts } = truth(world, env);
    const paidMerchants = sum([...MERCHANTS, "walk-in"].map((merchant) => ledger.balance(`${MERCHANT}${merchant}`, USD)));
    if (paidMerchants !== cleared) return `merchants were credited ${paidMerchants}, the card network cleared ${cleared}`;
    const funded = -ledger.balance(FUNDING, USD);
    if (funded !== GENESIS_USD + deposits) return `the wallet was funded ${funded}, the rail settled ${GENESIS_USD + deposits}`;
    const sold = sum(payouts.map(({ amount }) => amount.amount));
    const wallet = ledger.balance(WALLET_AVAILABLE, USD) + ledger.balance(WALLET_HELD, USD);
    if (wallet !== funded - cleared - sold) return `the wallet holds ${wallet}, funding less spend and payouts is ${funded - cleared - sold}`;
    for (const currency of ["EUR", "GBP", "USDC"]) {
      const delivered = sum(payouts.filter(({ delivers }) => delivers.currency === currency).map(({ delivers }) => delivers.amount));
      const booked = ledger.balance(`${PAYOUT}${currency}`, currency);
      if (booked !== delivered) return `${currency} payouts booked ${booked}, the rail delivered ${delivered}`;
    }
    return true;
  };
  const noOrphanedHolds: Check = ({ node }) => {
    const ledger = ledgerOf(node);
    const held = ledger.balance(WALLET_HELD, USD);
    if (held !== 0) return `${held} is still held when nothing is left to run`;
    const open = [
      ...ledger.metas<AuthMeta>("auth").filter(([, meta]) => meta.state === "held" || meta.state === "pending").map(([id]) => id),
      ...ledger.metas<PayMeta>("pay").filter(([, meta]) => meta.state === "reserved").map(([id]) => `pay ${id}`),
    ];
    return open.length === 0 || `${open[0]} never closed`;
  };
  return { "no-phantom-money": noPhantomMoney, "no-orphaned-holds": noOrphanedHolds };
}

export const checks: Readonly<Record<string, Check>> = {
  "entries-balance": entriesBalance,
  "no-negative-balance": noNegativeBalance,
  "no-hold-past-ttl": noHoldPastTtl,
};
