/** Largest seed: a seed is an unsigned 32-bit integer. */
export const DST_MAX_SEED = 0xffff_ffff;

/** A deterministic source of randomness. The same seed and stream give the same draws. */
export interface DstRandom {
  /** A float in `[0, 1)`. */
  readonly next: () => number;
  /** An integer in `[min, max]`, both ends included. */
  readonly int: (min: number, max: number) => number;
  /** `true` with probability `p`. */
  readonly chance: (p: number) => boolean;
  /** One item of a list that is not empty. */
  readonly pick: <T>(items: ReadonlyArray<T>) => T;
}

/** Murmur3's finalizer: nearby inputs land far apart, so neighbouring seeds share no run of draws. */
function mix(value: number): number {
  let h = value >>> 0;
  h = Math.imul(h ^ (h >>> 16), 0x85eb_ca6b);
  h = Math.imul(h ^ (h >>> 13), 0xc2b2_ae35);
  return (h ^ (h >>> 16)) >>> 0;
}

/**
 * Mulberry32 over `(seed, ...stream)`. Each stream is independent of the others: the kernel gives every
 * step its own, so removing one step leaves the draws of the rest unchanged.
 */
export function makeDstRandom(seed: number, ...stream: ReadonlyArray<number>): DstRandom {
  let state = mix(seed);
  for (const part of stream) state = mix((Math.imul(state, 31) + part + 0x9e37_79b9) >>> 0);

  const next = (): number => {
    state = (state + 0x6d2b_79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 0x1_0000_0000;
  };
  return {
    next,
    int: (min, max) => min + Math.floor(next() * (max - min + 1)),
    chance: (p) => next() < p,
    pick: (items) => {
      if (items.length === 0) throw new Error("DstRandom.pick needs a list that is not empty");
      return items[Math.floor(next() * items.length)]!;
    },
  };
}
