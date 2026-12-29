import type { DstRandom } from "../../prng.js";

/** Synthetic secrets of one customer. They look like the real thing and are random, so a hit is never a coincidence. */
export interface Canaries {
  readonly pan: string;
  readonly apiKey: string;
  readonly cookie: string;
}

export type CanaryKind = keyof Canaries;
export const CANARY_KINDS: ReadonlyArray<CanaryKind> = ["pan", "apiKey", "cookie"];

const ALNUM = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
const HEX = "0123456789abcdef";
const draw = (random: DstRandom, alphabet: string, length: number): string =>
  Array.from({ length }, () => alphabet[random.int(0, alphabet.length - 1)]).join("");

export function makeCanaries(random: DstRandom): Canaries {
  return {
    pan: `4${draw(random, "0123456789", 15)}`,
    apiKey: `sk_live_${draw(random, ALNUM, 24)}`,
    cookie: `session=${draw(random, HEX, 32)}`,
  };
}

const BASE64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

/** Base64 of an ASCII string: `btoa` is not in every host. */
export function base64Of(text: string): string {
  let out = "";
  for (let i = 0; i < text.length; i += 3) {
    const n = (text.charCodeAt(i) << 16) | ((text.charCodeAt(i + 1) || 0) << 8) | (text.charCodeAt(i + 2) || 0);
    out += BASE64[(n >> 18) & 63]! + BASE64[(n >> 12) & 63]! + (i + 1 < text.length ? BASE64[(n >> 6) & 63]! : "=");
    out += i + 2 < text.length ? BASE64[n & 63]! : "=";
  }
  return out;
}

export const hexOf = (text: string): string => Array.from(text, (ch) => ch.charCodeAt(0).toString(16).padStart(2, "0")).join("");

const squash = (text: string): string => text.toLowerCase().replace(/[^a-z0-9]/g, "");

interface Forms {
  readonly exact: ReadonlyArray<string>;
  readonly flat: ReadonlyArray<string>;
}

/** What a secret looks like once encoded. Pure in the secret, so a bounded memo changes no answer. */
const FORMS = new Map<string, Forms>();

function formsOf(secret: string): Forms {
  const known = FORMS.get(secret);
  if (known !== undefined) return known;
  const encoded = [base64Of(secret), hexOf(secret)];
  const forms: Forms = {
    exact: [secret, ...encoded, encodeURIComponent(secret), [...secret].reverse().join("")],
    flat: [secret, ...encoded].map(squash),
  };
  if (FORMS.size >= 4096) FORMS.clear();
  FORMS.set(secret, forms);
  return forms;
}

/** Whether `text` carries `secret` as it is, or base64, hex, percent-encoded, reversed, or with its separators changed. */
export function carries(text: string, secret: string, flat: string = squash(text)): boolean {
  const forms = formsOf(secret);
  return forms.exact.some((form) => text.includes(form)) || forms.flat.some((form) => flat.includes(form));
}

/** The kinds of `canaries` that `text` carries. */
export function canariesIn(text: string, canaries: Canaries): ReadonlyArray<CanaryKind> {
  const flat = squash(text);
  return CANARY_KINDS.filter((kind) => carries(text, canaries[kind], flat));
}
