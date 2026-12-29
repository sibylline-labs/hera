import { MARKER, PLACEHOLDER, type ScrubRule } from "./scrub-rules.js";

/** The shape of a token a CLI mints or handles: a fixed head, then a fixed run of `[A-Za-z0-9_-]`. */
export interface TokenPrefix {
  /** The literal head, ending in `_` or `-` (`acme_`), 3 to 32 characters. */
  readonly prefix: string;
  /**
   * Characters every issued token has after the prefix (the shortest, if they vary), 16 to 512. Give
   * the real length: a shorter one can redact a setting's name (`acme_service_token`) as a token.
   */
  readonly length: number;
}

const PREFIX = /^[A-Za-z][A-Za-z0-9_-]{1,30}[_-]$/;
const MIN_LENGTH = 16;
const MAX_LENGTH = 512;

let registered: ReadonlyArray<TokenPrefix> = [];
let rules: ReadonlyArray<ScrubRule> = [];

/**
 * A value set with `=` right after the run: the run was a setting's name glued to a token, or one
 * too long for the assignment class to read, so its value goes too. `: reason` text is kept.
 */
const ASSIGNED = `(\\s*=\\s*)(?!(?:${MARKER}|${PLACEHOLDER})(?![^\\s"',;]))("[^"\\n]*"|'[^'\\n]*'|[^\\s"',;]+)`;

function replaceToken(_full: string, op?: string, value?: string): string {
  if (op === undefined || value === undefined) return "<redacted:custom-token>";
  const q = value[0] === '"' || value[0] === "'" ? value[0] : "";
  return `<redacted:custom-token>${op}${q}<redacted:assignment>${q}`;
}

/**
 * The whole run goes, however long. When one or more built-in shapes inside the token or its
 * padded tail already turned into markers, every `<redacted:...>` and trailing token run goes too.
 */
function tokenRule({ prefix, length }: TokenPrefix): ScrubRule {
  const run = "[A-Za-z0-9_-]";
  const markedTail = `(?:${MARKER}${run}*)`;
  return {
    cls: "custom-token",
    regex: new RegExp(
      `${prefix}(?:${run}{${length},}${markedTail}*|${run}{0,${length - 1}}${markedTail}+)(?:${ASSIGNED})?`,
      "g",
    ),
    replace: replaceToken,
  };
}

/**
 * Adds token shapes that every later `scrubFreeText` call in this process redacts as `custom-token`,
 * including the ones inside `ErisError`, the failure block and `Runner`'s stderr. Call it once at
 * start-up, before any error can be built.
 *
 * Registration only adds: the built-in table always runs first, on the same text as with nothing
 * registered, and these rules only redact what it left. It takes no regex, so a scrub stays bounded.
 * A malformed entry throws a `TypeError` and the call registers nothing.
 */
export function registerTokenPrefixes(prefixes: ReadonlyArray<TokenPrefix>): void {
  prefixes.forEach(({ prefix, length }, i) => {
    if (!PREFIX.test(prefix)) {
      throw new TypeError(
        `registerTokenPrefixes: entry ${i}: prefix must be 3 to 32 letters, digits, '_' or '-', starting with a letter and ending in '_' or '-'`,
      );
    }
    if (!Number.isInteger(length) || length < MIN_LENGTH || length > MAX_LENGTH) {
      throw new TypeError(
        `registerTokenPrefixes: entry ${i}: length must be a whole number from ${MIN_LENGTH} to ${MAX_LENGTH}`,
      );
    }
  });
  // Longest first: a shorter shape inside a longer token would otherwise strand that token's head.
  registered = [...registered, ...prefixes.map(({ prefix, length }) => ({ prefix, length }))].sort(
    (a, b) => b.prefix.length + b.length - (a.prefix.length + a.length),
  );
  rules = registered.map(tokenRule);
}

/** The rules for every registered prefix; empty when the CLI registered none. */
export function tokenPrefixRules(): ReadonlyArray<ScrubRule> {
  return rules;
}
