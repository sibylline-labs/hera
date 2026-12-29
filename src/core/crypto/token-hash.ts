/** What a service needs to store a token as a hash and check a presented one against it. */

const encoder = new TextEncoder()

/** Lowercase hex, two digits a byte. */
export function bytesToHex(bytes: ArrayBuffer): string {
  return Array.from(new Uint8Array(bytes), (b) => b.toString(16).padStart(2, "0")).join("")
}

/** Lowercase hex SHA-256 of `data`; a string is hashed as its UTF-8 bytes. */
export async function sha256Hex(data: Uint8Array | string): Promise<string> {
  const bytes = typeof data === "string" ? encoder.encode(data) : data
  return bytesToHex(await crypto.subtle.digest("SHA-256", bytes as Uint8Array<ArrayBuffer>))
}

/**
 * Whether two strings are equal, in a time that depends on their lengths and not on where they
 * first differ, so a caller cannot guess a token one character at a time. A length mismatch
 * answers `false` at once: the length is not hidden, the content is.
 *
 * It compares UTF-16 code units, since encoding first would fold a lone surrogate into U+FFFD and
 * call two different strings equal. Case matters: lowercase both sides of a hex compare.
 */
export function constantTimeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false
  let diff = 0
  for (let i = 0; i < a.length; i += 1) diff |= a.charCodeAt(i) ^ b.charCodeAt(i)
  return diff === 0
}
