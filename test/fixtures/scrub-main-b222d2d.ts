/**
 * Frozen 13-class free-text redactor table (`b222d2d`), the first that takes an opener's value with
 * it, so changes to the live table never leak a secret it redacted.
 */

interface FloorRule {
  readonly regex: RegExp;
  readonly replace: string | ((...args: string[]) => string);
}

const MARKER = "<redacted:[a-z-]{1,40}>";
const IS_MARKER_VALUE = `${MARKER}(?![^\\s"',;])`;
const PLACEHOLDER = "<[A-Za-z]{1,20}(?:[ _.|-][A-Za-z]{1,20}){0,5}>";
const EXACT_PLACEHOLDER = new RegExp(`^${PLACEHOLDER}$`);
const IS_PLACEHOLDER_VALUE = `${PLACEHOLDER}[\`)\\].:!?]{0,3}(?![^\\s"',;])`;
const KNOWN_AUTH_SCHEMES = "(?:Bearer|Basic|Token|Digest|Negotiate|NTLM|OAuth|DPoP)";

const SECRET_KEYWORD_GROUP =
  "(?:secret|token|password|passwd|pwd|api[_-]?key|apikey|access[_-]?key|private[_-]?key|client[_-]?secret|auth[_-]?token|bearer|session[_-]?key|signing[_-]?key|webhook[_-]?secret|encryption[_-]?key|master[_-]?key|credentials?)";

const anyCase = (source: string): string => source.replace(/[a-z]/gi, (c) => `[${c.toLowerCase()}${c.toUpperCase()}]`);

const NAME_REST = `(?:[A-Za-z0-9_.-]|${MARKER}){0,128}`;

const AUTHORIZATION = anyCase("Authorization");
const OPENER = `(?:${AUTHORIZATION}|${anyCase(SECRET_KEYWORD_GROUP)}${NAME_REST})`;
const SCHEME = `(?:${AUTHORIZATION}\\s*[:=]\\s*[A-Za-z][A-Za-z0-9._-]{0,40}|(?:^|[\\s:=])${anyCase(KNOWN_AUTH_SCHEMES)}|${anyCase("Bearer")})`;
const CHAIN =
  `(?:(?:(?<=${OPENER}["']?\\s*)(?:\\.[A-Za-z0-9_.-]{0,128})?["']?\\s*[:=]\\s*|(?<=${OPENER}["']?\\s*[:=]\\s*["']?)\\s*|(?<=${SCHEME}\\s*)\\s+|(?<=${SCHEME}\\s+))` +
  `(?:"[^"\\n]*"?|'[^'\\n]*'?|[^\\s"',;]+))*`;
const TAIL = `(?:[A-Za-z0-9_-]|\\.(?=[A-Za-z0-9_-])|${MARKER})*${CHAIN}`;
const BEARER_CHAR = "[A-Za-z0-9._~+/=-]";

const AWS_KEY_ID: FloorRule = {
  regex: /\b(?:A3T[A-Z0-9]|AKIA|AGPA|AIDA|AROA|AIPA|ANPA|ANVA|ASIA)[A-Z0-9]{16}(?![A-Z0-9])/g,
  replace: "<redacted:aws-key>",
};

const KNOWN_SCHEME = "(?:postgres(?:ql)?|mysql|mongodb(?:\\+srv)?|redis(?:s)?|amqp(?:s)?)";
const URL_CREDENTIAL: FloorRule = {
  regex: new RegExp(
    `(?<!${MARKER}|[A-Za-z0-9_+.-])(?:[A-Za-z0-9_+.-]|${MARKER})+:\\/\\/(?:[^\\s:@/"'<]*${MARKER}|[^\\s:@/"']+:(?:(?!${MARKER}@)[^\\s@/"']+@|(?<=[A-Za-z0-9_]${anyCase(KNOWN_SCHEME)}:\\/\\/[^\\s:@/"']+:)${MARKER}))[^\\s"']*${CHAIN}`,
    "g",
  ),
  replace: "<redacted:conn-string>",
};

const PRESERVED_VALUES = new Set(["true", "false", "null", "undefined", "none"]);

const VERB = "(?:read|write|list|get|put|create|update|delete|remove|admin|manage|execute|spend|use|view|sign|verify|encrypt|decrypt|rotate|revoke|grant|issue|mint|all)";
const VERB_LITERAL = new RegExp(`^${VERB}(?::${VERB}){0,3}[\`)\\].,!?]{0,3}$`);
const ATTACHED_COLON = /[A-Za-z0-9_.-]:$/;

const isKept = (value: string): boolean => EXACT_PLACEHOLDER.test(value) || PRESERVED_VALUES.has(value);
const ASSIGN = `${SECRET_KEYWORD_GROUP}${NAME_REST}["']?\\s*[:=]\\s*`;

const SCRUB_RULES: ReadonlyArray<FloorRule> = [
  {
    regex:
      /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
    replace: "<redacted:pem>",
  },
  {
    regex: new RegExp(
      `("private_key"\\s*:\\s*")(?!<redacted:gcp-private-key>")(?:[^"\\\\]|\\\\.)+(")(?![A-Za-z0-9_<])${CHAIN}`,
      "g",
    ),
    replace: "$1<redacted:gcp-private-key>$2",
  },
  {
    regex: new RegExp(`(${ASSIGN})(?:"(?!${MARKER}")([^"\\n]{4,})"|'(?!${MARKER}')([^'\\n]{4,})')${CHAIN}`, "gi"),
    replace: (full, prefix, double, single) => {
      const quote = double === undefined ? "'" : '"';
      return isKept(double ?? single!) ? full! : `${prefix}${quote}<redacted:assignment>${quote}`;
    },
  },
  {
    regex: new RegExp(
      `(?<![^@\\s"'])(?=[^@\\s"']+@[^\\s"'])([^@\\s"']*?${KNOWN_SCHEME}:\\/\\/(?!${MARKER}@)[^:\\s/@"']+:)(?!${MARKER}@)(?:[^@\\s"']*?${OPENER}[:=][^@\\s"']*[^\\s"',;]*${CHAIN}|[^@\\s"']+)`,
      "gi",
    ),
    replace: "$1<redacted:conn-string>",
  },
  URL_CREDENTIAL,
  {
    regex: new RegExp(
      `(?<![A-Za-z0-9_-])(?=[A-Za-z0-9_-]+\\.[A-Za-z0-9_-]{10,}\\.[A-Za-z0-9_-]{10})([A-Za-z0-9_-]*?)eyJ[A-Za-z0-9_-]{10,}\\.[A-Za-z0-9_-]{10,}\\.[A-Za-z0-9_-]{10}${TAIL}`,
      "g",
    ),
    replace: "$1<redacted:jwt>",
  },
  {
    regex: new RegExp(`sib_[0-9A-Za-z]{26}_[A-Za-z0-9_-]{43}${TAIL}`, "g"),
    replace: "<redacted:sib-token>",
  },
  {
    regex: new RegExp(`sibdc_[A-Za-z]{8}_[A-Za-z0-9_-]{43}${TAIL}`, "g"),
    replace: "<redacted:sibdc-code>",
  },
  AWS_KEY_ID,
  {
    regex: new RegExp(
      `(aws_secret_access_key\\s*[:=]\\s*['"]?)[A-Za-z0-9/+=]{20,80}(?![^\\s"',;])${CHAIN}`,
      "gi",
    ),
    replace: "$1<redacted:aws-key>",
  },
  {
    regex: new RegExp(`(?:(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{16}|github_pat_[A-Za-z0-9_]{20})${TAIL}`, "g"),
    replace: "<redacted:github-token>",
  },
  {
    regex: new RegExp(`xox[baprs]-[A-Za-z0-9-]{10}${TAIL}`, "g"),
    replace: "<redacted:slack-token>",
  },
  {
    regex: new RegExp(`AIza[0-9A-Za-z_-]{35}${TAIL}`, "g"),
    replace: "<redacted:google-api-key>",
  },
  {
    regex: new RegExp(
      `\\b(?:sk-(?:ant-|proj-|live-|test-)?[A-Za-z0-9_-]{12}|(?:ol|sib|sk|pk|rk)_(?:live|test)_[A-Za-z0-9_-]{8}|sib_[0-9A-HJKMNP-TV-Z]{26}_[A-Za-z0-9_-]|lin_api_[A-Za-z0-9_-]{12})${TAIL}`,
      "g",
    ),
    replace: "<redacted:sk-key>",
  },
  {
    regex: new RegExp(
      `(Authorization\\s*[:=]\\s*${KNOWN_AUTH_SCHEMES}\\s+)(?!${IS_MARKER_VALUE})[^\\s"',;]+${CHAIN}`,
      "gi",
    ),
    replace: "$1<redacted:auth-header>",
  },
  {
    regex: new RegExp(
      `(Authorization\\s*[:=]\\s*)(?!${KNOWN_AUTH_SCHEMES}\\s)[A-Za-z][A-Za-z0-9._-]{0,40}\\s+[^\\s"',;]+${CHAIN}`,
      "gi",
    ),
    replace: "$1<redacted:auth-header>",
  },
  {
    regex: new RegExp(
      `(Bearer\\s+)(?!${IS_MARKER_VALUE})(?:${BEARER_CHAR}{16}|${BEARER_CHAR}*${MARKER})[^\\s"',;]*${CHAIN}`,
      "gi",
    ),
    replace: "$1<redacted:auth-header>",
  },
  {
    regex: new RegExp(`((?:x-api-key|api-key)\\s*[:=]\\s*)(?!${IS_MARKER_VALUE})[^\\s"',;]+${CHAIN}`, "gi"),
    replace: "$1<redacted:auth-header>",
  },
  URL_CREDENTIAL,
  {
    regex: new RegExp(`(${ASSIGN})(?!${IS_MARKER_VALUE}|${IS_PLACEHOLDER_VALUE})([^\\s"',;]{4,})${CHAIN}`, "gi"),
    replace: (full, prefix, value) =>
      isKept(value!) || (ATTACHED_COLON.test(prefix!) && VERB_LITERAL.test(value!))
        ? full!
        : `${prefix}<redacted:assignment>`,
  },
  {
    regex: /\b(?:0x)?[0-9a-fA-F]{64}\b/g,
    replace: "<redacted:assignment>",
  },
];

const MAX_PASSES = 32;

/** The frozen table, repeated to its fixed point. */
export function scrubChainedFloor(text: string): string {
  let out = text;
  for (let pass = 0; pass < MAX_PASSES; pass++) {
    const next = SCRUB_RULES.reduce((acc, { regex, replace }) => acc.replace(regex, replace as string), out);
    if (next === out) break;
    out = next;
  }
  return out;
}
