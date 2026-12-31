/**
 * The HMAC keys behind a configured secret, for `HeraMac` and `HeraWebhook`.
 *
 * Invariants:
 *  - A string loses ONE trailing line ending (`HeraConfig.stripTrailingNewline`); a second is part of
 *    the secret.
 *  - An empty string is unset, never a key.
 *  - The bytes are copies, so a caller cannot change a keyring's own.
 */
import * as Redacted from "effect/Redacted"
import { Keyring, stripTrailingNewline } from "../config/index.js"

/**
 * An HMAC secret: a string (its UTF-8 bytes, one trailing `\r?\n` stripped, empty = unset) or a
 * versioned `Keyring`, either one bare or `Redacted`.
 */
export type HeraMacKey = string | Redacted.Redacted<string> | Keyring | Redacted.Redacted<Keyring>

export interface MacKeys {
  /** The key that signs: a keyring's current version. */
  readonly current: Uint8Array<ArrayBuffer>
  /** Every key that verifies, in keyring order. */
  readonly all: ReadonlyArray<Uint8Array<ArrayBuffer>>
}

/** The keys of `secret`, or `undefined` when it is unset. */
export function macKeys(secret: HeraMacKey): MacKeys | undefined {
  const unwrapped: unknown = Redacted.isRedacted(secret)
    ? Redacted.value(secret as Redacted.Redacted<unknown>)
    : secret
  if (unwrapped instanceof Keyring) {
    return {
      current: Uint8Array.from(unwrapped.currentKey),
      all: unwrapped.entries.map((entry) => Uint8Array.from(entry.key)),
    }
  }
  if (typeof unwrapped !== "string") return undefined
  const bytes = new Uint8Array(new TextEncoder().encode(stripTrailingNewline(unwrapped)))
  return bytes.byteLength === 0 ? undefined : { current: bytes, all: [bytes] }
}
