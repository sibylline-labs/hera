/**
 * ULID minting: 48 bits of milliseconds (10 characters), then 80 random bits (16 characters),
 * in Crockford Base32.
 */

import { Ulid } from "./ids.js";

const CROCKFORD = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
const RANDOM_BYTES = 10;

/** `length` Base32 characters of the non-negative safe integer `value`, high digit first. */
function encode(value: number, length: number): string {
  let out = "";
  let rest = value;
  for (let i = 0; i < length; i++) {
    out = CROCKFORD.charAt(rest % 32) + out;
    rest = Math.floor(rest / 32);
  }
  return out;
}

/**
 * The deterministic ULID of an instant and a byte string: the same two inputs always give the
 * same id, so bytes derived from content (a digest) name that content the same way every time.
 * The random part is the first 80 bits of `randomness`, big-endian; later bytes are ignored.
 * A negative `ms` reads as 0 and a fraction is dropped.
 *
 * @throws RangeError when `randomness` holds fewer than ten bytes.
 */
export function ulidFrom(ms: number, randomness: Uint8Array): Ulid {
  if (randomness.length < RANDOM_BYTES) {
    throw new RangeError(`ulidFrom needs ${RANDOM_BYTES} bytes of randomness`);
  }
  // Two 40-bit halves: each stays inside the safe integer range.
  const half = (start: number): string =>
    encode(
      randomness.subarray(start, start + 5).reduce((value, byte) => value * 256 + byte, 0),
      8,
    );
  return Ulid.make(encode(Math.max(0, Math.floor(ms)), 10) + half(0) + half(5));
}

/** A fresh ULID stamped with `nowMs` (the wall clock by default). */
export function mintUlid(nowMs: number = Date.now()): Ulid {
  return ulidFrom(nowMs, crypto.getRandomValues(new Uint8Array(RANDOM_BYTES)));
}

/**
 * A fresh `<prefix>_<ULID>`. `prefix` excludes the underscore: `mintPrefixed("lease")` gives
 * `lease_<ULID>`. Brand the result with your own schema, such as `LeaseId.make(...)`.
 */
export function mintPrefixed<const P extends string>(prefix: P, nowMs?: number): `${P}_${string}` {
  return `${prefix}_${mintUlid(nowMs)}`;
}
