import { describe, expect, test } from "vitest";
import { scrubFreeText } from "../src/cli/errors/index.js";

const PHRASE = "abandon ability able about above absent absorb abstract absurd abuse access accident";
const R = "<redacted:assignment>";

function fixedPoint(raw: string): string {
  const once = scrubFreeText(raw).text;
  const twice = scrubFreeText(once);
  expect(twice.text, raw).toBe(once);
  expect(twice.redactions, raw).toEqual([]);
  return once;
}

describe("governed names that are also English words", () => {
  // admits: algorithmic: a secret under a seed, session, cookie, auth or mnemonic name prints; which
  // name spellings and value shapes redact is regex behaviour, with no type.
  test.each([
    ["MNEMONIC=abandon", `MNEMONIC=${R}`],
    ["SEED_PHRASE: abandonability", `SEED_PHRASE: ${R}`],
    ["x-auth-token: abcd1234", `x-auth-token: ${R}`],
    ["SEED: 1234", `SEED: ${R}`],
    ["--AUTH=ok12", `--AUTH=${R}`],
    ["BASIC_AUTH_PASS: correcthorse", `BASIC_AUTH_PASS: ${R}`],
    ["x-session: abcdef", `x-session: ${R}`],
    ["session: x9y8z7w6 trailing", `session: ${R} trailing`],
    ["authorized: abcdefghijklmnopqr", `authorized: ${R}`],
    ["seed: 4815162342", `seed: ${R}`],
    ["cookie: sid=abcdef0123456789", `cookie: ${R}`],
    ["session: s.<redacted:sk-key>tail x", `session: ${R} x`],
    ['{"session": "abcdefgh"}', `{"session": "${R}"}`],
    ["Authorization: abcdef0123456789", `Authorization: ${R}`],
    ["AUTH_HEADER=Basic dXNlcjpwYXNz", `AUTH_HEADER=Basic ${R}`],
    ["AUTH=SESSION = hunter22", `AUTH=${R}`],
    [`MNEMONIC=${PHRASE}`, `MNEMONIC=${R}`],
    [`seed: ${PHRASE}, then retry`, `seed: ${R}, then retry`],
  ])("redacts %s", (raw, text) => {
    expect(fixedPoint(raw)).toBe(text);
  });

  // admits: algorithmic: a prose name that swallows its value, and with it the credential assignment
  // inside; a callback cannot decline a match and rescan it, so the pattern has to.
  test.each([
    ["cookie: secret=abcdefg", `cookie: secret=${R}`],
    ["GET /cb?auth=ok&token=hunter", `GET /cb?auth=ok&token=${R}`],
    ["auth:token=hunter", `auth:token=${R}`],
  ])("redacts only the credential inside %s", (raw, text) => {
    expect(fixedPoint(raw)).toBe(text);
  });

  // admits: algorithmic: an over-wide name or value shape that eats ordinary diagnostics; regex
  // behaviour has no type.
  test.each([
    "the only accepted grants are 'authorized: /pls', '/close-out'",
    "End-to-end probe from the TPM session: filing the pull request",
    "the fixture seed: deterministic, so replays match",
    "Session: 3 of 4 workers failed to start",
    "Co-authored-by: Claude",
    "author: renovate-bot-example",
    "authority: srn:example:org/abcdef",
    "https://auth.example.com: connection refused",
    "run it with --session=my-session",
    "AUTH=true",
    "auth: none",
    "SESSION=<value>",
    "session:<member>:<grant>",
    "AUTHORIZATION: Bearer <token>",
  ])("keeps %s", (raw) => {
    expect(scrubFreeText(raw)).toEqual({ text: raw, redactions: [] });
  });

  // admits: algorithmic: a new name whose quoted match takes the next name's opening quote, so the
  // password that name governs prints; the order of the two rule sets has no type.
  test("never takes a name the table needs", () => {
    const out = fixedPoint('say "auth: " token="hunter2 and more"');
    expect(out).not.toContain("hunter2");
    expect(out).not.toContain("and more");
  });
});
