import {
  anyCase,
  chainAfter,
  IS_MARKER_VALUE,
  KNOWN_AUTH_SCHEMES,
  MARKER,
  OPENER,
  PLACEHOLDER,
  replaceBare,
  replaceQuoted,
  type ScrubRule,
} from "./scrub-rules.js";

/**
 * Governed names that are also English words: `auth`, `session`, `seed` and `cookie`, plus `mnemonic`.
 *
 * The names and the prose guard follow eris's outbound scan. These rules see only text that
 * `SCRUB_RULES` left unchanged and only turn text into markers, so adding one can never make a value
 * print that the table redacts. That is why they are not rows of the table.
 *
 * A match cannot be declined and scanned again inside, so the guard is part of the pattern. Every
 * quantifier a repeated name can restart is bounded.
 */

const NAME_CHAR = "[A-Za-z0-9_-]";
/** The rest of a name after its word. */
const REST = `${NAME_CHAR}{0,64}`;
const MNEMONIC = anyCase("mnemonic");
/** `author`, `authored` and `authority` name no secret; `authorized` and `authorization` can. */
const WORD = `(?:${anyCase("seed|session|cookie")}|${anyCase("auth")}(?!${anyCase("or")}(?![iI][sSzZ])))`;
const ANY_NAME = `(?:${MNEMONIC}|${WORD})${REST}`;
const OPERATOR = `["']?\\s*[:=]\\s*`;
/**
 * Behind the operator, a name spelled as a key: `mnemonic`, or a name with a `_`, a digit or an inner
 * `-`, or one all in upper case. The dashes of a flag (`--session`) are not part of its name.
 */
const AFTER_KEY_NAME =
  `(?<=(?:${MNEMONIC}|[0-9_]|[A-Za-z0-9]-)${NAME_CHAR}{0,128}${OPERATOR}` +
  `|(?<!${NAME_CHAR})-{0,2}[A-Z]{4,128}${OPERATOR})`;
/** An auth scheme before the value stays visible. */
const SCHEME = `${anyCase(KNOWN_AUTH_SCHEMES)}\\s`;
const SCHEME_IF_ANY = `(?:${SCHEME}\\s*|(?!${SCHEME}))`;

const VALUE_CHAR = `[^\\s"',;]`;
/** One character of a value, not counting the markers before it. */
const UNIT = `(?:${MARKER})*(?!${MARKER})${VALUE_CHAR}`;
/**
 * A value that can be a secret under a name that can be prose: 16 characters, or 8 with a digit, or
 * text that runs on after a marker. An English word, a slash command or a short id is none of these.
 */
const SECRET_SHAPED =
  `(?=(?:${UNIT}){16}|(?=(?:${UNIT}){8})(?:${UNIT}){0,14}(?:${MARKER})*[0-9]` +
  `|(?:${UNIT}){0,15}(?:${MARKER})+${VALUE_CHAR})`;
/** Only placeholders, `<member>:<grant>` included, and at most closing punctuation. */
const IS_PLACEHOLDERS = `${PLACEHOLDER}(?::${PLACEHOLDER}){0,7}[\`)\\].:!?]{0,3}(?!${VALUE_CHAR})`;

const CHAIN = chainAfter(`(?:${OPENER}|${ANY_NAME})`);

export const NAME_RULES: ReadonlyArray<ScrubRule> = [
  {
    cls: "assignment",
    regex: new RegExp(
      `(${ANY_NAME}${OPERATOR})(?:"(?!${MARKER}")([^"\\n]{4,})"|'(?!${MARKER}')([^'\\n]{4,})')${CHAIN}`,
      "g",
    ),
    replace: replaceQuoted,
  },
  // An unquoted recovery phrase: 12 to 24 short words, all of them the secret.
  {
    cls: "assignment",
    regex: new RegExp(
      `((?:${MNEMONIC}|${anyCase("seed")})${REST}${OPERATOR})(?:[A-Za-z]{3,8}\\s+){11,23}[A-Za-z]{3,8}(?![A-Za-z0-9])${CHAIN}`,
      "g",
    ),
    replace: "$1<redacted:assignment>",
  },
  {
    cls: "assignment",
    regex: new RegExp(
      `(${ANY_NAME}${OPERATOR}(?:${AFTER_KEY_NAME}${SCHEME_IF_ANY}|${SCHEME_IF_ANY}${SECRET_SHAPED}))(?!${IS_MARKER_VALUE}|${IS_PLACEHOLDERS})(${VALUE_CHAR}{4,})${CHAIN}`,
      "g",
    ),
    replace: replaceBare,
  },
];
