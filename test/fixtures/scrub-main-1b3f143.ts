/**
 * Frozen 11-class free-text redactor table (`1b3f143`), kept as a monotonicity floor fixture so
 * changes to the 13-class linear rule table never leak a secret that the 11-class table redacted.
 */

const SECRET_KEYWORD_GROUP =
  "(?:secret|token|password|passwd|pwd|api[_-]?key|apikey|access[_-]?key|private[_-]?key|client[_-]?secret|auth[_-]?token|bearer|session[_-]?key|signing[_-]?key|webhook[_-]?secret|encryption[_-]?key|master[_-]?key|credentials?)";

interface FloorRule {
  readonly regex: RegExp;
  readonly replace: string | ((...args: string[]) => string);
}

const FLOOR_RULES: ReadonlyArray<FloorRule> = [
  {
    regex:
      /("private_key"\s*:\s*)"-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----\\n?"/g,
    replace: '$1"<redacted:gcp-private-key>"',
  },
  {
    regex:
      /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
    replace: "<redacted:pem>",
  },
  {
    regex: /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g,
    replace: "<redacted:jwt>",
  },
  {
    regex: /\b(?:A3T[A-Z0-9]|AKIA|AGPA|AIDA|AROA|AIPA|ANPA|ANVA|ASIA)[A-Z0-9]{16}\b/g,
    replace: "<redacted:aws-key>",
  },
  {
    regex: /\b(?:(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{16,}|github_pat_[A-Za-z0-9_]{20,})\b/g,
    replace: "<redacted:github-token>",
  },
  {
    regex: /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g,
    replace: "<redacted:slack-token>",
  },
  {
    regex: /\bAIza[0-9A-Za-z_-]{35}\b/g,
    replace: "<redacted:google-api-key>",
  },
  {
    regex:
      /\b(?:sk-(?:ant-|proj-|live-|test-)?[A-Za-z0-9_-]{12,}|(?:ol|sib|sk|pk|rk)_(?:live|test)_[A-Za-z0-9_-]{8,}|sib_[0-9A-HJKMNP-TV-Z]{26}_[A-Za-z0-9_-]+|lin_api_[A-Za-z0-9_-]{12,})\b/g,
    replace: "<redacted:sk-key>",
  },
  {
    regex: /(\bAuthorization\s*[:=]\s*(?:Bearer|Basic|Token|Digest)\s+)[^\s"',;]+/gi,
    replace: "$1<redacted:auth-header>",
  },
  {
    regex: /(\bBearer\s+)[A-Za-z0-9._~+/=-]{16,}/g,
    replace: "$1<redacted:auth-header>",
  },
  {
    regex: /(\b(?:x-api-key|api-key)\s*[:=]\s*)[^\s"',;]+/gi,
    replace: "$1<redacted:auth-header>",
  },
  {
    regex:
      /\b((?:postgres(?:ql)?|mysql|mongodb(?:\+srv)?|redis(?:s)?|amqp(?:s)?):\/\/[^:\s/@"']+:)(?!<redacted:)([^@\s"']+)(@[^\s"']+)/gi,
    replace: "$1<redacted:conn-string>$3",
  },
  {
    regex: new RegExp(
      `(\\b[A-Za-z0-9_.-]*${SECRET_KEYWORD_GROUP}[A-Za-z0-9_.-]*\\s*[:=]\\s*)(?:(")([^"\\n]{4,})(")|(')([^'\\n]{4,})(')|([^\\s"',;\\n]{4,}))`,
      "gi",
    ),
    replace: (
      full: string,
      prefix: string,
      dq1: string,
      dqVal: string,
      dq2: string,
      sq1: string,
      sqVal: string,
      sq2: string,
      bareVal: string,
    ) => {
      const val = dqVal ?? sqVal ?? bareVal ?? "";
      if (
        val.startsWith("<redacted:") ||
        val === "true" ||
        val === "false" ||
        val === "null" ||
        val === "undefined" ||
        val === "none"
      ) {
        return full;
      }
      if (dq1) return `${prefix}${dq1}<redacted:assignment>${dq2}`;
      if (sq1) return `${prefix}${sq1}<redacted:assignment>${sq2}`;
      return `${prefix}<redacted:assignment>`;
    },
  },
  {
    regex: /\b(?:0x)?[0-9a-fA-F]{64}\b/g,
    replace: "<redacted:assignment>",
  },
];

/** Applies the frozen 11-class `1b3f143` table in a single pass. */
export function scrubElevenClassFloor(source: string): string {
  let out = source;
  for (const rule of FLOOR_RULES) {
    const regex = new RegExp(rule.regex.source, rule.regex.flags);
    out =
      typeof rule.replace === "string"
        ? out.replace(regex, rule.replace)
        : out.replace(regex, rule.replace);
  }
  return out;
}
