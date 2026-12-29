import type { Money } from "./shared.js";

/** What one whole unit is worth in millionths of a US dollar, and how many minor units it has. */
const CURRENCIES: Readonly<Record<string, { readonly microUsd: number; readonly minorPerUnit: number }>> = {
  USD: { microUsd: 1_000_000, minorPerUnit: 100 },
  EUR: { microUsd: 1_080_000, minorPerUnit: 100 },
  GBP: { microUsd: 1_270_000, minorPerUnit: 100 },
  USDC: { microUsd: 1_000_000, minorPerUnit: 1_000_000 },
};

export const isQuoted = (currency: string): boolean => Object.hasOwn(CURRENCIES, currency);

/**
 * What `sell` buys at the mid rate less `spreadBps` basis points, rounded down to a whole minor unit. The
 * arithmetic is in integers, so a rail and a ledger that both round down agree to the last unit.
 */
export function convert(sell: Money, currency: string, spreadBps: number): Money {
  const from = CURRENCIES[sell.currency];
  const to = CURRENCIES[currency];
  if (from === undefined || to === undefined) throw new Error(`no rate from ${sell.currency} to ${currency}`);
  const above = BigInt(sell.amount) * BigInt(from.microUsd) * BigInt(to.minorPerUnit) * BigInt(10_000 - spreadBps);
  const below = BigInt(to.microUsd) * BigInt(from.minorPerUnit) * 10_000n;
  return { amount: Number(above / below), currency };
}
