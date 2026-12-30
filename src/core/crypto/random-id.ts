import { randomHexUnsafe } from "effect/crypto/SecureRandom"

/** `bytes` random bytes as lowercase hex, drawn again when all zero: W3C calls such a trace or span id invalid. */
export function randomHexId(bytes: number): string {
  for (;;) {
    const hex = randomHexUnsafe(bytes)
    if (/[^0]/.test(hex)) return hex
  }
}
