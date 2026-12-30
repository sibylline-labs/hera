/** What a service needs to store a token as a hash and check a presented one against it. */

import { timingSafeEqual } from "effect/crypto/Mac"
import * as Effect from "effect/Effect"
import { digestSha256Hex } from "./hera-crypto.js"

/** Lowercase hex SHA-256 of `data`; a string is hashed as its UTF-8 bytes. */
export function sha256Hex(data: Uint8Array | string): Promise<string> {
  return Effect.runPromise(digestSha256Hex(data))
}

function codeUnits(value: string): Uint8Array {
  const units = Uint16Array.from({ length: value.length }, (_, i) => value.charCodeAt(i))
  return new Uint8Array(units.buffer)
}

/**
 * Whether two strings are equal, in a time that depends on their lengths and not on where they
 * first differ, so a caller cannot guess a token one character at a time. A length mismatch
 * answers `false` at once: the length is not hidden, the content is.
 *
 * It compares UTF-16 code units, since encoding as UTF-8 would fold a lone surrogate into U+FFFD and
 * call two different strings equal. Case matters: lowercase both sides of a hex compare.
 */
export function constantTimeEqual(a: string, b: string): boolean {
  return a.length === b.length && timingSafeEqual(codeUnits(a), codeUnits(b))
}
