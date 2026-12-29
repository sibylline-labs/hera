import fc from "fast-check";
import { describe, expect, test } from "vitest";
import { registerTokenPrefixes, scrubFreeText } from "../src/cli/errors/index.js";
import {
  AWS_EXAMPLE_KEY,
  JWT_IO,
  PEM_BEGIN_PRIVATE,
  PEM_END_PRIVATE,
} from "./fixtures/provider-tokens.js";
import { scrubElevenClassFloor } from "./fixtures/scrub-main-1b3f143.js";
import { scrubChainedFloor } from "./fixtures/scrub-main-b222d2d.js";

const join = (...parts: string[]) => parts.join("");

const ULID = "01HZY3N8Q2W5K7M9P1R3T5V7X9";
const PEM_CANARY = "SEC_PEM_CANARY_01";
const GCP_CANARY = "SEC_GCP_CANARY_02";
const JWT_CANARY = "SflKxwRJSMeKKF2Q";
const SIB_CANARY = "SEC_SIB_CANARY_04";
const AWS_CANARY = "IOSFODNN7EXAMPLE";
const GHP_CANARY = "SEC0GHP0CANARY06";
const XOXB_CANARY = "SEC0XOXB0CANARY07";
const AIZA_CANARY = "SEC_AIZA_CANARY_08";
const SK_CANARY = "SEC_SKANT_CANARY_09";
const HEX64_CANARY = "abcdef0123456789abcdef0123456789";
const RAW16_CANARY = "HUNTER2_VAL_16CH";
const RAW8_CANARY = "HUNTER99";

const PEM_FRAG = join(PEM_BEGIN_PRIVATE, "\n", PEM_CANARY, "\n", PEM_END_PRIVATE);
const GCP_FRAG = join(
  '{"private_key": "',
  PEM_BEGIN_PRIVATE,
  "\\n",
  GCP_CANARY,
  "\\n",
  PEM_END_PRIVATE,
  '\\n"}',
);
const SIB_FRAG = join("sib_", ULID, "_", SIB_CANARY, "_", "A".repeat(25));
const GHP_FRAG = join("gh", "p_", GHP_CANARY, "0".repeat(20));
const XOXB_FRAG = join("xo", "xb-", "1234567890-", XOXB_CANARY);
const AIZA_FRAG = join("AI", "za", AIZA_CANARY, "_", "C".repeat(16));
const SK_FRAG = join("sk", "-ant-", SK_CANARY, "_", "d".repeat(12));
const HEX64_FRAG = join("0x", HEX64_CANARY, HEX64_CANARY);

function assertRedactedAndFixedPoint(raw: string, secret: string): string {
  const once = scrubFreeText(raw);
  expect(once.text, raw).not.toContain(secret);
  const twice = scrubFreeText(once.text);
  expect(twice.text, raw).toBe(once.text);
  expect(twice.redactions, raw).toEqual([]);
  return once.text;
}

describe("repeated headers and governed NAMEs in credential position", () => {
  // admits: algorithmic: repeated HTTP auth headers, custom RFC 7235 schemes, bare `:` separators,
  // and governed NAME= assignments in credential position have no static type; regex lookahead
  // ordering must hand the trailing secret to the innermost header or assignment rule.
  test.each([
    [`Authorization: Bearer  Authorization: Basic  API_TOKEN= ${RAW8_CANARY}`, RAW8_CANARY],
    [`%21Authorization: Basic Authorization: Basic ${RAW8_CANARY}`, RAW8_CANARY],
    [`Authorization: Basic  x-api-key:  API_TOKEN= ${RAW8_CANARY}`, RAW8_CANARY],
    [`x-api-key:  API_TOKEN= ${RAW8_CANARY}`, RAW8_CANARY],
    [`Authorization: Negotiate  api-key= ${RAW8_CANARY}`, RAW8_CANARY],
    [`Authorization: CustomScheme  Bearer  ${RAW16_CANARY}`, RAW16_CANARY],
    [`Authorization: Negotiate  aws_secret_access_key =  ${RAW16_CANARY}`, RAW16_CANARY],
    [`Authorization: Negotiate  DB_PASSWORD:  ${RAW16_CANARY}`, RAW16_CANARY],
    [`Authorization: Basic  Authorization: Bearer  : ${RAW16_CANARY}`, RAW16_CANARY],
    ["Bearer  RAW_SECRET_VAL_16CHARS : : step", "RAW_SECRET_VAL_16CHARS"],
    [`Authorization: Bearer  API_TOKEN= API_TOKEN=  ${RAW8_CANARY}`, RAW8_CANARY],
  ])("redacts trailing secret in %s", (raw, secret) => {
    assertRedactedAndFixedPoint(raw, secret);
  });
});

describe("glued tokens, URLs, and >60-char prefixes before governed openers", () => {
  // admits: algorithmic: glued dictionary-opener splitting, multi-marker token absorption,
  // marker-atomic URL userinfo on 64-hex usernames, and >60-char assignment prefixes are runtime
  // regex properties invisible to TypeScript types and AST lint.
  test.each([
    [`${JWT_IO}api-key=%21${RAW16_CANARY}`, RAW16_CANARY],
    [`${SIB_FRAG}${RAW8_CANARY}API_TOKEN= `, RAW8_CANARY],
    [`${SIB_FRAG}${RAW8_CANARY}x-api-key: https://u:p@`, RAW8_CANARY],
    [`${SK_FRAG}${GHP_FRAG}${GHP_FRAG}`, GHP_CANARY],
    [`Bearer ${RAW16_CANARY}${GHP_FRAG}${XOXB_FRAG}`, XOXB_CANARY],
    [`Bearer ${RAW8_CANARY}${XOXB_FRAG}`, RAW8_CANARY],
    [`Authorization: Negotiate :Authorization: Basic ${RAW8_CANARY}`, RAW8_CANARY],
    [`@db.example.com/app${GHP_FRAG}api-key=${RAW8_CANARY}`, RAW8_CANARY],
    [`${HEX64_FRAG}API_TOKEN=${RAW8_CANARY}`, RAW8_CANARY],
    [`${"x".repeat(200)}_DB_PASSWORD=${RAW8_CANARY}`, RAW8_CANARY],
    [`${HEX64_FRAG}.https://u:p@Bearer `, HEX64_CANARY],
    [`postgres://user:${HEX64_FRAG}api-key=@db.example.com/app`, HEX64_CANARY],
    [`https://u:p@${XOXB_FRAG}.${PEM_FRAG}API_TOKEN=@db.example.com/app${RAW16_CANARY}:`, RAW16_CANARY],
    [`https://u:p@${AWS_EXAMPLE_KEY}Bearer :${RAW16_CANARY}`, RAW16_CANARY],
    [`${XOXB_FRAG}.aws_secret_access_key1. = ${RAW16_CANARY}`, RAW16_CANARY],
    [`postgres://user:a?token=;${RAW16_CANARY}@db.example.com/app`, RAW16_CANARY],
    [`${SIB_FRAG}postgres://user:pa/${RAW16_CANARY}@db.example.com/app`, RAW16_CANARY],
  ])("redacts glued secret in %s", (raw, secret) => {
    assertRedactedAndFixedPoint(raw, secret);
  });

  // admits: algorithmic: a 64-hex username in `postgres://<64-hex>@host` turns into a marker on
  // pass 1, and the known-scheme rule must not split it at the marker's own `:` on pass 2.
  test("postgres://<64-hex>@host/path is a single-scrub fixed point without nested markers", () => {
    const raw = `postgres://${"a".repeat(64)}@h.com/x`;
    const out = assertRedactedAndFixedPoint(raw, "a".repeat(16));
    expect(out).toBe("<redacted:conn-string>");
  });

  // admits: algorithmic: a rule that takes an opener (`x-api-key: Authorization:`, `<token>secret=`)
  // must take its value too, whatever that value is, and deeply chained `;`-nested URLs or glued
  // `:Authorization:` headers must reach a fixed point on the first scrubFreeText call.
  test.each([
    [`token=Authorization=${RAW16_CANARY}`, RAW16_CANARY, "token=<redacted:assignment>"],
    [`x-api-key: Authorization=${RAW16_CANARY}`, RAW16_CANARY, "x-api-key: <redacted:auth-header>"],
    [
      `x-api-key: Authorization: ${RAW16_CANARY}`,
      RAW16_CANARY,
      "x-api-key: <redacted:auth-header>",
    ],
    [
      "x-api-key: Authorization: Bearer Basic ,",
      "Basic",
      "x-api-key: <redacted:auth-header> ,",
    ],
    ["secret=x-api-key=,", "x-api-key", "secret=<redacted:assignment>,"],
    [join("sk", "-ant-", "1234567890123456token=="), "token", "<redacted:sk-key>"],
    [join("gh", "p_", "1".repeat(30), "secret=123"), "secret", "<redacted:github-token>"],
    [
      join("ey", "JhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.aaaaaaaaaapwd=="),
      "pwd",
      "<redacted:jwt>",
    ],
    [
      `${AIZA_FRAG}https://u:${RAW16_CANARY}@host.example/path`,
      RAW16_CANARY,
      "<redacted:conn-string>",
    ],
    [
      `${SIB_FRAG}postgres://user:${RAW16_CANARY}@db.example.com/app`,
      RAW16_CANARY,
      "<redacted:conn-string>",
    ],
    [
      `Authorization= ${RAW16_CANARY} ${GHP_FRAG}`,
      RAW16_CANARY,
      "Authorization= <redacted:auth-header>",
    ],
    [
      `Bearer ${XOXB_FRAG}${AIZA_FRAG}token=<value>${RAW16_CANARY}`,
      RAW16_CANARY,
      "Bearer <redacted:slack-token>",
    ],
    [`${"Authorization: Basic :".repeat(150)}${RAW8_CANARY}`, RAW8_CANARY, null],
    [
      `${"ftp://".repeat(15)}${Array.from({ length: 15 }, (_, i) => `u${i}:SEC${i}@h${i}`).join(";")}`,
      "SEC0",
      null,
    ],
  ])("an opener takes its value with it, to a fixed point: %s", (raw, secret, exact) => {
    const out = assertRedactedAndFixedPoint(raw, secret);
    if (exact !== null) expect(out).toBe(exact);
  });
});

describe("a token glued before a URL whose password is a token", () => {
  const TOKEN_TAIL = "TAIL0TAIL1TAIL2TAIL3";
  // admits: algorithmic: a URL rule that keeps the characters before `://` as a scheme prints the end
  // of the glued token once the password is already a marker; regex interplay has no type.
  test.each([
    ["https", XOXB_FRAG],
    ["wss", AIZA_FRAG],
    ["git+ssh", GHP_FRAG],
    ["postgres", XOXB_FRAG],
  ])("%s", (scheme, password) => {
    for (const head of [join("gh", "p_", "0".repeat(16)), join("xo", "xb-", "1234567890"), SK_FRAG]) {
      const raw = `${head}${TOKEN_TAIL}${scheme}://user:${password}@h.io/p`;
      const out = assertRedactedAndFixedPoint(raw, password);
      for (let i = 0; i < TOKEN_TAIL.length; i += 5) expect(out, raw).not.toContain(TOKEN_TAIL.slice(i, i + 5));
    }
  });
});

/** A credential whose every 8-character window is unique, so a leaked head or tail of it shows. */
interface FuzzFragment {
  readonly frag: string;
  readonly pieces: ReadonlyArray<string>;
}

const plain = (frag: string): FuzzFragment => ({ frag, pieces: [] });

function credential(prefix: string, tag: string, length: number, suffix = ""): FuzzFragment {
  let body = "";
  for (let i = 0; body.length < length; i++) body += `${tag}${String(i).padStart(2, "0")}q`;
  body = body.slice(0, length);
  const pieces = Array.from({ length: Math.floor((length - 8) / 4) + 1 }, (_, i) => body.slice(i * 4, i * 4 + 8));
  return { frag: join(prefix, body, suffix), pieces: [...pieces, body.slice(-8)] };
}

const TOKENS: ReadonlyArray<FuzzFragment> = [
  { frag: JWT_IO, pieces: [JWT_CANARY] },
  credential(join("sib_", ULID, "_"), "Sb", 45),
  credential("sibdc_BCDFGHJK_", "Sd", 45),
  { frag: AWS_EXAMPLE_KEY, pieces: [AWS_CANARY] },
  credential(join("gh", "p_"), "Gh", 36),
  credential(join("github", "_pat_"), "Gp", 40),
  credential(join("xo", "xb-"), "Sl", 30),
  credential(join("AI", "za"), "Ai", 38),
  credential(join("sk", "-ant-"), "Sk", 28),
  { frag: HEX64_FRAG, pieces: [HEX64_CANARY] },
  { frag: RAW16_CANARY, pieces: [RAW16_CANARY] },
];

const DIFFERENTIAL_FRAGMENTS: ReadonlyArray<FuzzFragment> = [
  ...TOKENS,
  credential(join(PEM_BEGIN_PRIVATE, "\n"), "Pm", 20, join("\n", PEM_END_PRIVATE)),
  credential(join('{"private_key": "', PEM_BEGIN_PRIVATE, "\\n"), "Gc", 20, join("\\n", PEM_END_PRIVATE, '\\n"}')),
  { frag: "pa/Ss/W0rd9x", pieces: ["Ss/W0rd9"] },
  ...[
    "Authorization: Bearer ",
    "Authorization: Basic ",
    "Authorization: Negotiate ",
    "Bearer ",
    "x-api-key: ",
    "api-key=",
    "API_TOKEN=",
    "secret.name=",
    "DB_PASSWORD: ",
    "aws_secret_access_key = ",
    '"private_key": "',
    "postgres://user:",
    "https://u:p@",
    "https://user:",
    "://",
    "@db.example.com/app",
    '"',
    ":",
    ".",
    "%21",
    "\n",
    "SESSION=",
    "session: ",
    "auth",
    "x-auth: ",
    "cookie: ",
    "MNEMONIC=",
    "SEED_PHRASE: ",
    '"session": "',
    "<token>",
    "<your api key>",
  ].map(plain),
];

const fragment = fc.constantFrom(...DIFFERENTIAL_FRAGMENTS);
const token = fc.constantFrom(...TOKENS);
/** `<token>scheme://user:<token>@host`: the marker the password becomes must not hide the first token. */
const gluedUrl = fc.tuple(
  token,
  fc.constantFrom(...["https://", "wss://", "HTTPS://", "git+ssh://", "foo://", "postgres://", "redis://"].map(plain)),
  fc.constantFrom(...["u:", "user:", ""].map(plain)),
  token,
  fc.constantFrom(...["@h.io/p", "@host"].map(plain)),
);
const concatenation = fc
  .array(fc.oneof({ weight: 5, arbitrary: fragment.map((f) => [f]) }, { weight: 1, arbitrary: gluedUrl }), {
    minLength: 1,
    maxLength: 7,
  })
  .map((groups) => groups.flat());

describe("differential monotonicity against both frozen tables (20,000 runs per join)", () => {
  // admits: algorithmic: concatenations of credential shapes, headers, NAMEs and glued URLs must
  // never leak any part of a secret that either frozen table redacted, and must converge to a fixed
  // point; no static type or finite example list covers the combinations.
  test.each([
    ["spaced", " "],
    ["glued", ""],
  ])("%s join reports 0 regressions vs both tables and 0 non-idempotent runs", (_label, joiner) => {
    const failures: string[] = [];
    fc.assert(
      fc.property(concatenation, (parts) => {
        const raw = parts.map((p) => p.frag).join(joiner);
        const once = scrubFreeText(raw).text;
        const twice = scrubFreeText(once);
        if (twice.text !== once || twice.redactions.length > 0) failures.push(`non-idempotent: ${raw}`);
        const floors = [scrubElevenClassFloor(raw), scrubChainedFloor(raw)];
        for (const piece of parts.flatMap((p) => p.pieces)) {
          if (once.includes(piece) && floors.some((floor) => !floor.includes(piece))) {
            failures.push(`regression (${piece}): ${raw} -> ${once}`);
          }
        }
      }),
      { numRuns: 20_000, seed: 4437 },
    );
    expect(failures.slice(0, 5)).toEqual([]);
  }, 60_000);

  // admits: algorithmic: registering consumer token prefixes must remain strictly additive over
  // arbitrary header/NAME concatenations and never expose a secret that built-in scrubFreeText hid.
  test("consumer registerTokenPrefixes stays additive and idempotent across concatenations", () => {
    const customPrefix = "ord_";
    const customToken = join(customPrefix, ULID, "_", "Z".repeat(43));
    const pool: ReadonlyArray<FuzzFragment> = [
      ...DIFFERENTIAL_FRAGMENTS,
      { frag: customToken, pieces: ["ZZZZZZZZZZZZZZZZ"] },
      plain(customPrefix),
    ];

    const builtInSnapshots: Array<{ raw: string; builtInText: string; parts: ReadonlyArray<FuzzFragment> }> = [];
    fc.assert(
      fc.property(fc.array(fc.constantFrom(...pool), { minLength: 1, maxLength: 7 }), (parts) => {
        const raw = parts.map((p) => p.frag).join("");
        builtInSnapshots.push({ raw, builtInText: scrubFreeText(raw).text, parts });
        return true;
      }),
      { numRuns: 2_000, seed: 4437 },
    );

    registerTokenPrefixes([{ prefix: customPrefix, length: 70 }]);

    let additiveViolations = 0;
    let nonFixedPoint = 0;
    for (const { raw, builtInText, parts } of builtInSnapshots) {
      const once = scrubFreeText(raw);
      const twice = scrubFreeText(once.text);
      if (twice.text !== once.text || twice.redactions.length > 0) nonFixedPoint++;
      for (const piece of parts.flatMap((p) => p.pieces)) {
        if (once.text.includes(piece) && !builtInText.includes(piece)) additiveViolations++;
      }
    }

    expect({ additiveViolations, nonFixedPoint }).toEqual({
      additiveViolations: 0,
      nonFixedPoint: 0,
    });
  });
});
