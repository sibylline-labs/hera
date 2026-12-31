import { type DstRandom, makeDstRandom } from "../prng.js";
import type { DoStorage } from "../storage.js";

/** An amount in the currency's minor unit: cents for `USD`, millionths for `USDC`. */
export interface Money {
  readonly amount: number;
  readonly currency: string;
}

export interface TwinDelay {
  readonly min: number;
  readonly max: number;
}

export interface TwinOptions<Fault extends string> {
  /** Where the twin keeps its state. Give it a node of its own (`context.peer("issuer").storage`), so a crash of the caller leaves it alone. */
  readonly storage: DoStorage;
  /** Decides every fault and delay. Draw it in the suite's `generate` and carry it in each message. */
  readonly seed: number;
  /** True time in milliseconds: the suite's `onClock` value, not the caller's skewed `context.now()`. */
  readonly now: () => number;
  /** The probability of each fault, from 0 (off) to 1 (always). Default: 0.15 each. */
  readonly faults?: Readonly<Partial<Record<Fault, number>>> | undefined;
}

const DEFAULT_FAULT_RATE = 0.15;

/** An FNV hash over UTF-16 units: spreads ids over PRNG streams. Not a security digest. */
function hash(text: string): number {
  let h = 0x811c_9dc5;
  for (let i = 0; i < text.length; i += 1) h = Math.imul(h ^ text.charCodeAt(i), 0x0100_0193);
  return h >>> 0;
}

export interface TwinDraws<Fault extends string> {
  /** Whether `fault` strikes the operation `id`. */
  readonly strikes: (fault: Fault, id: string) => boolean;
  readonly random: (purpose: string, id: string) => DstRandom;
}

/**
 * Every draw has its own stream, named by its purpose and the operation it is for. Nothing depends on the
 * order of calls, so dropping one step or turning one fault off leaves every other answer as it was.
 */
export function makeTwinDraws<Fault extends string>({ seed, faults }: TwinOptions<Fault>): TwinDraws<Fault> {
  const random = (purpose: string, id: string) => makeDstRandom(seed, hash(purpose), hash(id));
  return {
    random,
    strikes: (fault, id) => random(`fault:${fault}`, id).chance(faults?.[fault] ?? DEFAULT_FAULT_RATE),
  };
}

export const within = (random: DstRandom, { min, max }: TwinDelay): number => random.int(min, max);

/** Counts calls per storage key: 1 on the first call, 2 on the next. */
export const makeTwinCounter = (storage: DoStorage) => (key: string): number => {
  const next = (storage.get<number>(key) ?? 0) + 1;
  storage.put(key, next);
  return next;
};

/** An amount a rail accepts: a whole, positive number of minor units. */
export const isPayable = ({ amount }: Money): boolean => Number.isSafeInteger(amount) && amount > 0;

/** JSON with sorted keys and no `undefined`: equal for equal bodies, however they were built or stored. */
export function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (typeof value !== "object" || value === null) return JSON.stringify(value) ?? "null";
  const entries = Object.entries(value).filter(([, item]) => item !== undefined);
  return `{${entries.sort(([a], [b]) => (a < b ? -1 : 1)).map(([key, item]) => `${JSON.stringify(key)}:${canonical(item)}`).join(",")}}`;
}
