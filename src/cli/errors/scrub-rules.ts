/**
 * The 13 credential redaction classes and the ordered rule table `scrubFreeText` applies. A prefix a
 * CLI registers (`token-prefixes.ts`) redacts as `custom-token`, outside the 13.
 *
 * Classes, shapes and pass order follow eris's outbound scan (`packages/outbound-scan/src/redact.ts`).
 * Three properties hold over and above eris's shapes:
 *
 * - Monotonic on the shapes Hera's earlier tables redacted: a rule never yields to a header or NAME
 *   it finds inside its own match. It takes that opener whole, and `CHAIN` takes the opener's value
 *   with it, so no text falls between the rule that yielded and the rule that was meant to follow.
 * - Linear: a rule starts only on its own literal or at the start of a run, a NAME's tail is bounded,
 *   and the two rules that look ahead over a whole run (`jwt`, known-scheme `conn-string`) do it once
 *   per run.
 * - Exact-marker guards: a pass that takes an arbitrary run as its value (`auth-header`,
 *   `conn-string`, `gcp-private-key`, `assignment`) declines that run only when it is exactly one
 *   marker and nothing more, so it never re-redacts its own output and never ships a tail glued to
 *   a marker.
 *
 * Order is load-bearing:
 *
 * 1. `pem` first: its block holds spaces, so any rule that takes a run could cut its opening line.
 *    `gcp-private-key` then takes the whole JSON string the block sat in.
 * 2. Quoted `assignment` values next, so no later rule takes a string's closing quote for an opening one.
 * 3. `conn-string` before every token class: a password can hold a token and a NAME, and a token class
 *    taking both would take the `@host` that ends the password too. The rule for other schemes runs
 *    again after the token classes, for a token that is the userinfo.
 * 4. `sib-token` and `sibdc-code` right after `jwt`: their base64url secret can contain `sk-` or
 *    `ghp_`, and a later class taking only that run would leave the token head in plaintext.
 * 5. `auth-header` before the bare `assignment`: `Authorization: Bearer …` also matches `NAME: value`.
 *
 * `scrub-names.ts` adds the names that are also English words, over what this table leaves.
 *
 * `scrubFreeText` repeats the table until the text stops changing, so an `\b`-anchored id glued to a
 * later class's match is redacted on the next pass, once that match is a marker.
 */

/** Every redaction class, in eris's fixed order. */
export const REDACTION_CLASSES = [
  "pem",
  "jwt",
  "sib-token",
  "sibdc-code",
  "aws-key",
  "github-token",
  "slack-token",
  "google-api-key",
  "sk-key",
  "auth-header",
  "gcp-private-key",
  "conn-string",
  "assignment",
] as const;

export type RedactionClass = (typeof REDACTION_CLASSES)[number];

/** What a scrub can report: eris's classes, or a token shape the CLI registered itself. */
export type ScrubClass = RedactionClass | "custom-token";

export interface ScrubRule {
  readonly cls: ScrubClass;
  readonly regex: RegExp;
  readonly replace: string | ((...args: string[]) => string);
}

/** Regex source for exactly one marker. */
export const MARKER = "<redacted:[a-z-]{1,40}>";
/** A value run that is exactly one marker: the marker, then no further value character. */
export const IS_MARKER_VALUE = `${MARKER}(?![^\\s"',;])`;
/**
 * A documentation placeholder (`<value>`, `<your api key>`): short words of letters only. A digit, a
 * long run or any other character fails it, so a bracketed credential still reads as a value.
 */
export const PLACEHOLDER = "<[A-Za-z]{1,20}(?:[ _.|-][A-Za-z]{1,20}){0,5}>";
const EXACT_PLACEHOLDER = new RegExp(`^${PLACEHOLDER}$`);
/** A bare value run that is one placeholder and at most closing punctuation, nothing glued after. */
const IS_PLACEHOLDER_VALUE = `${PLACEHOLDER}[\`)\\].:!?]{0,3}(?![^\\s"',;])`;
export const KNOWN_AUTH_SCHEMES = "(?:Bearer|Basic|Token|Digest|Negotiate|NTLM|OAuth|DPoP)";

const SECRET_KEYWORD_GROUP =
  "(?:secret|token|password|passwd|pwd|api[_-]?key|apikey|access[_-]?key|private[_-]?key|client[_-]?secret|auth[_-]?token|bearer|session[_-]?key|signing[_-]?key|webhook[_-]?secret|encryption[_-]?key|master[_-]?key|credentials?)";

/** `source` with each letter in either case, for use inside a rule that is itself case-sensitive. */
export const anyCase = (source: string): string => source.replace(/[a-z]/gi, (c) => `[${c.toLowerCase()}${c.toUpperCase()}]`);

/** What may follow the keyword in a governed NAME, bounded so no rule rescans a long run. */
const NAME_REST = `(?:[A-Za-z0-9_.-]|${MARKER}){0,128}`;

const AUTHORIZATION = anyCase("Authorization");
/** The end of a header name or governed NAME: the text after its operator is a credential. */
export const OPENER = `(?:${AUTHORIZATION}|${anyCase(SECRET_KEYWORD_GROUP)}${NAME_REST})`;
/** The end of an auth scheme: the text after the whitespace is a credential. */
const SCHEME = `(?:${AUTHORIZATION}\\s*[:=]\\s*[A-Za-z][A-Za-z0-9._-]{0,40}|(?:^|[\\s:=])${anyCase(KNOWN_AUTH_SCHEMES)}|${anyCase("Bearer")})`;
/**
 * Follows every run a rule takes. A run that ends on an opener (`<token>API_TOKEN`, or the
 * `Authorization:` in `Bearer Authorization: Basic <secret>`) has swallowed the anchor a later rule
 * needs, so the value goes with it, and so on while each value ends on another opener.
 */
export const chainAfter = (opener: string): string =>
  `(?:(?:(?<=${opener}["']?\\s*)(?:\\.[A-Za-z0-9_.-]{0,128})?["']?\\s*[:=]\\s*|(?<=${opener}["']?\\s*[:=]\\s*["']?)\\s*|(?<=${SCHEME}\\s*)\\s+|(?<=${SCHEME}\\s+))` +
  `(?:"[^"\\n]*"?|'[^'\\n]*'?|[^\\s"',;]+))*`;
const CHAIN = chainAfter(OPENER);
/** What can be glued after a token: more token characters, inner dots, earlier markers; then the chain. */
const TAIL = `(?:[A-Za-z0-9_-]|\\.(?=[A-Za-z0-9_-])|${MARKER})*${CHAIN}`;
const BEARER_CHAR = "[A-Za-z0-9._~+/=-]";

const AWS_KEY_ID: ScrubRule = {
  cls: "aws-key",
  regex: /\b(?:A3T[A-Z0-9]|AKIA|AGPA|AIDA|AROA|AIPA|ANPA|ANVA|ASIA)[A-Z0-9]{16}(?![A-Z0-9])/g,
  replace: "<redacted:aws-key>",
};

/** Schemes whose URL keeps its user and host. Their passwords often hold an unescaped `/`. */
const KNOWN_SCHEME = "(?:postgres(?:ql)?|mysql|mongodb(?:\\+srv)?|redis(?:s)?|amqp(?:s)?)";
/**
 * A URL with userinfo: the whole run goes, with whatever is glued before the scheme or after the
 * host. The lookbehind starts the run at its first character, so a token before the URL is never cut
 * in two and a long run is read once. Quotes end every run, so a JSON string's closing quote stays.
 * A bare token as userinfo (`https://<token>@host`) reads as `user:password` once it is a marker.
 */
const URL_CREDENTIAL: ScrubRule = {
  cls: "conn-string",
  regex: new RegExp(
    `(?<!${MARKER}|[A-Za-z0-9_+.-])(?:[A-Za-z0-9_+.-]|${MARKER})+:\\/\\/(?:[^\\s:@/"'<]*${MARKER}|[^\\s:@/"']+:(?:(?!${MARKER}@)[^\\s@/"']+@|(?<=[A-Za-z0-9_]${anyCase(KNOWN_SCHEME)}:\\/\\/[^\\s:@/"']+:)${MARKER}))[^\\s"']*${CHAIN}`,
    "g",
  ),
  replace: "<redacted:conn-string>",
};

const PRESERVED_VALUES = new Set(["true", "false", "null", "undefined", "none"]);

/**
 * A scope literal such as `secret:read`: generic verbs only, lowercase, joined by `:`, with at most
 * closing punctuation after. A closed list, so a value outside it (digits, symbols, any other word,
 * a glued tail) still redacts.
 */
const VERB = "(?:read|write|list|get|put|create|update|delete|remove|admin|manage|execute|spend|use|view|sign|verify|encrypt|decrypt|rotate|revoke|grant|issue|mint|all)";
const VERB_LITERAL = new RegExp(`^${VERB}(?::${VERB}){0,3}[\`)\\].,!?]{0,3}$`);
/** The name runs straight into its colon: no whitespace, no quote, and not an `=` operator. */
const ATTACHED_COLON = /[A-Za-z0-9_.-]:$/;

/** Values that name no secret: a documentation placeholder or a literal such as `true`. */
const isKept = (value: string): boolean => EXACT_PLACEHOLDER.test(value) || PRESERVED_VALUES.has(value);

/** Replaces a quoted value (`NAME="…"`), keeping its quotes. */
export function replaceQuoted(full = "", prefix = "", double?: string, single?: string): string {
  const quote = double === undefined ? "'" : '"';
  return isKept(double ?? single ?? "") ? full : `${prefix}${quote}<redacted:assignment>${quote}`;
}

/** Replaces a bare value (`NAME=…`), unless it is a literal or a scope verb. */
export function replaceBare(full = "", prefix = "", value = ""): string {
  const kept = isKept(value) || (ATTACHED_COLON.test(prefix) && VERB_LITERAL.test(value));
  return kept ? full : `${prefix}<redacted:assignment>`;
}

/** `NAME=` or `NAME:`, the name read from its keyword on, so a long prefix costs nothing. */
const ASSIGN = `${SECRET_KEYWORD_GROUP}${NAME_REST}["']?\\s*[:=]\\s*`;

export const SCRUB_RULES: ReadonlyArray<ScrubRule> = [
  {
    cls: "pem",
    // An opener with no end after it takes the rest unchanged: no later opener has an end either.
    regex:
      /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:(-----END [A-Z0-9 ]*PRIVATE KEY-----)|$)/g,
    replace: (full = "", end?: string) => (end === undefined ? full : "<redacted:pem>"),
  },
  // Any non-empty JSON "private_key" string value, PEM or not. The closing quote must end the
  // string (not open a glued next key or marker), so a second scrub never finds a quote this one
  // consumed.
  {
    cls: "gcp-private-key",
    regex: new RegExp(
      `("private_key"\\s*:\\s*")(?!<redacted:gcp-private-key>")(?:[^"\\\\]|\\\\.)+(")(?![A-Za-z0-9_<])${CHAIN}`,
      "g",
    ),
    replace: "$1<redacted:gcp-private-key>$2",
  },
  // A quoted value goes whole and before any other class reads inside it, so its closing quote is
  // never taken for the start of another value.
  {
    cls: "assignment",
    regex: new RegExp(`(${ASSIGN})(?:"(?!${MARKER}")([^"\\n]{4,})"|'(?!${MARKER}')([^'\\n]{4,})')${CHAIN}`, "gi"),
    replace: replaceQuoted,
  },
  // Known schemes keep scheme, user and host for triage; only the password goes. A password holding
  // `NAME=` reads as that name's value to the end of the run, so its host goes too.
  {
    cls: "conn-string",
    regex: new RegExp(
      `(?<![^@\\s"'])(?=[^@\\s"']+@[^\\s"'])([^@\\s"']*?${KNOWN_SCHEME}:\\/\\/(?!${MARKER}@)[^:\\s/@"']+:)(?!${MARKER}@)(?:[^@\\s"']*?${OPENER}[:=][^@\\s"']*[^\\s"',;]*${CHAIN}|[^@\\s"']+)`,
      "gi",
    ),
    replace: "$1<redacted:conn-string>",
  },
  URL_CREDENTIAL,
  {
    cls: "jwt",
    regex: new RegExp(
      `(?<![A-Za-z0-9_-])(?=[A-Za-z0-9_-]+\\.[A-Za-z0-9_-]{10,}\\.[A-Za-z0-9_-]{10})([A-Za-z0-9_-]*?)eyJ[A-Za-z0-9_-]{10,}\\.[A-Za-z0-9_-]{10,}\\.[A-Za-z0-9_-]{10}${TAIL}`,
      "g",
    ),
    replace: "$1<redacted:jwt>",
  },
  // sib_<26-char ULID>_<43 base64url>, plus a padded tail.
  {
    cls: "sib-token",
    regex: new RegExp(`sib_[0-9A-Za-z]{26}_[A-Za-z0-9_-]{43}${TAIL}`, "g"),
    replace: "<redacted:sib-token>",
  },
  // sibdc_<8-letter user code>_<43 base64url>: a device code redeems a fresh sib_ bearer.
  {
    cls: "sibdc-code",
    regex: new RegExp(`sibdc_[A-Za-z]{8}_[A-Za-z0-9_-]{43}${TAIL}`, "g"),
    replace: "<redacted:sibdc-code>",
  },
  AWS_KEY_ID,
  // eris's AWS secret shape, only where the value ends cleanly; a longer or non-base64 value (and
  // a NAME glued after it) is left whole for the assignment pass, which redacts all of it.
  {
    cls: "aws-key",
    regex: new RegExp(
      `(aws_secret_access_key\\s*[:=]\\s*['"]?)[A-Za-z0-9/+=]{20,80}(?![^\\s"',;])${CHAIN}`,
      "gi",
    ),
    replace: "$1<redacted:aws-key>",
  },
  {
    cls: "github-token",
    regex: new RegExp(`(?:(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{16}|github_pat_[A-Za-z0-9_]{20})${TAIL}`, "g"),
    replace: "<redacted:github-token>",
  },
  {
    cls: "slack-token",
    regex: new RegExp(`xox[baprs]-[A-Za-z0-9-]{10}${TAIL}`, "g"),
    replace: "<redacted:slack-token>",
  },
  {
    cls: "google-api-key",
    regex: new RegExp(`AIza[0-9A-Za-z_-]{35}${TAIL}`, "g"),
    replace: "<redacted:google-api-key>",
  },
  // sk-*, sk-ant-*, sk-proj-*, ol_live_*, lin_api_*, other *_live_/*_test_ keys, and a sib_ token
  // whose secret is shorter than the issued 43 characters.
  {
    cls: "sk-key",
    regex: new RegExp(
      `\\b(?:sk-(?:ant-|proj-|live-|test-)?[A-Za-z0-9_-]{12}|(?:ol|sib|sk|pk|rk)_(?:live|test)_[A-Za-z0-9_-]{8}|sib_[0-9A-HJKMNP-TV-Z]{26}_[A-Za-z0-9_-]|lin_api_[A-Za-z0-9_-]{12})${TAIL}`,
      "g",
    ),
    replace: "<redacted:sk-key>",
  },
  // Authorization with a known scheme: the scheme stays visible, the credential goes.
  {
    cls: "auth-header",
    regex: new RegExp(
      `(Authorization\\s*[:=]\\s*${KNOWN_AUTH_SCHEMES}\\s+)(?!${IS_MARKER_VALUE}|${IS_PLACEHOLDER_VALUE})[^\\s"',;]+${CHAIN}`,
      "gi",
    ),
    replace: "$1<redacted:auth-header>",
  },
  // Authorization with any other RFC 7235 scheme (or a raw key and no scheme): all of it goes, a
  // placeholder too, since the word before it can be the key.
  {
    cls: "auth-header",
    regex: new RegExp(
      `(Authorization\\s*[:=]\\s*)(?!${KNOWN_AUTH_SCHEMES}\\s)[A-Za-z][A-Za-z0-9._-]{0,40}\\s+[^\\s"',;]+${CHAIN}`,
      "gi",
    ),
    replace: "$1<redacted:auth-header>",
  },
  {
    cls: "auth-header",
    regex: new RegExp(
      `(Bearer\\s+)(?!${IS_MARKER_VALUE})(?:${BEARER_CHAR}{16}|${BEARER_CHAR}*${MARKER})[^\\s"',;]*${CHAIN}`,
      "gi",
    ),
    replace: "$1<redacted:auth-header>",
  },
  {
    cls: "auth-header",
    regex: new RegExp(`((?:x-api-key|api-key)\\s*[:=]\\s*)(?!${IS_MARKER_VALUE}|${IS_PLACEHOLDER_VALUE})[^\\s"',;]+${CHAIN}`, "gi"),
    replace: "$1<redacted:auth-header>",
  },
  URL_CREDENTIAL,
  {
    cls: "assignment",
    regex: new RegExp(`(${ASSIGN})(?!${IS_MARKER_VALUE}|${IS_PLACEHOLDER_VALUE})([^\\s"',;]{4,})${CHAIN}`, "gi"),
    replace: replaceBare,
  },
  // Standalone 64-hex private keys (0x-prefixed or raw).
  {
    cls: "assignment",
    regex: /\b(?:0x)?[0-9a-fA-F]{64}\b/g,
    replace: "<redacted:assignment>",
  },
];
