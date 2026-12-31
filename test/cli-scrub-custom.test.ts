import fc from "fast-check";
import { beforeAll, describe, expect, test } from "vitest";
import {
  ErisError,
  registerTokenPrefixes,
  renderFailureBlock,
  scrubFreeText,
} from "../src/cli/errors/index.js";
import { expectLinearTime } from "./fixtures/linear-time.js";
import { AWS_EXAMPLE_KEY, GITHUB_TOKEN_A, JWT_HS256 } from "./fixtures/provider-tokens.js";

const ORG = "01HZY3N8Q2W5K7M9P1R3T5V7X9";
const LEASE = `acme_${ORG}_${"A".repeat(43)}`;
const HANDLE = `zed-${"b".repeat(20)}`;
const SHORT_SLACK = ["xo", "xb-", "0".repeat(10)].join("");
const SHORT_GH = ["gh", "p_", "0".repeat(16)].join("");

function fixedPoint(raw: string): string {
  const once = scrubFreeText(raw).text;
  const twice = scrubFreeText(once);
  expect(twice.text, raw).toBe(once);
  expect(twice.redactions, raw).toEqual([]);
  return once;
}

describe("documentation placeholders after a name or an auth header", () => {
  // admits: algorithmic: a fix hint's placeholder printed as a redacted value, so the reader cannot
  // tell what to type; regex behaviour has no type.
  test.each([
    "eris config set dev STRIPE_API_KEY=<value>",
    "API_KEY=<stripe-api-key>",
    "API_KEY=<YOUR_API_KEY>, then retry",
    'API_KEY="<your api key>"',
    "API_KEY='<value>'",
    "API_KEY=<your api key>",
    "Run `eris config set dev API_KEY=<value>`.",
    "Authorization: Bearer <token>",
    "curl -H 'Authorization: Basic <user and password>'",
    "x-api-key: <api-key>",
    "send api-key=<your key>.",
  ])("keeps %s", (raw) => {
    expect(scrubFreeText(raw)).toEqual({ text: raw, redactions: [] });
  });

  // admits: algorithmic: a guard that keeps any value starting with or wrapped in angle brackets,
  // shipping the secret in it; regex behaviour has no type.
  test.each([
    ["DB_PASSWORD=<hunter2>", "hunter2"],
    ["DB_PASSWORD=<value>hunter", "hunter"],
    ["DB_PASSWORD=<value>:hunter", "hunter"],
    ['DB_PASSWORD="<value>hunter"', "hunter"],
    [`DB_PASSWORD=<${"abcdefg".repeat(4)}>`, "abcdefg"],
    ["DB_PASSWORD=<correct/horse>", "horse"],
    [`API_TOKEN=<${GITHUB_TOKEN_A}>`, "AAAA"],
    ["DB_PASSWORD=<value", "value"],
    ["Authorization: Bearer <hunter2>", "hunter2"],
    ["Authorization: Bearer <token>hunter", "hunter"],
    ["Authorization: rawkey <token>", "rawkey"],
    ["x-api-key: <key>:hunter", "hunter"],
  ])("redacts %s", (raw, secret) => {
    expect(fixedPoint(raw)).not.toContain(secret);
  });
});

describe("the assignment rule and generic verb literals", () => {
  // admits: algorithmic: a scope literal in a fix hint printed as a redacted value, so the reader
  // cannot tell what to request; regex behaviour has no type.
  test.each([
    "secret:read",
    "secret:write",
    "secret:list",
    "a secret:read root must be execute-only",
    "Request a secret:write root alone, then retry.",
    "scopes: secret:read, secret:list.",
    "token:read:list",
    "(secret:read)",
  ])("keeps %s", (raw) => {
    expect(scrubFreeText(raw)).toEqual({ text: raw, redactions: [] });
  });

  // admits: algorithmic: the verb exemption widening into a hole that ships a real value; a closed
  // list and an attached colon are the only shape that passes, so each neighbour must still redact.
  test.each([
    ["secret: read", "read"],
    ["secret=read", "read"],
    ["secret:read1", "read1"],
    ["secret:readXYZ", "readXYZ"],
    ["secret:abc123def", "abc123def"],
    ["secret:r3ad", "r3ad"],
    ['secret:"read"', "read"],
    ["secret:read:hunter2", "hunter2"],
    ["SECRET:READ", "READ"],
    ["password:hunter", "hunter"],
    ["secret:read-only", "read-only"],
  ])("redacts %s", (raw, value) => {
    expect(fixedPoint(raw)).not.toContain(value);
  });

  // admits: algorithmic: a second scrub re-matching the kept literal; fixed point is the contract.
  test("is a fixed point on a kept literal", () => {
    expect(fixedPoint("a secret:read root")).toBe("a secret:read root");
  });
});

describe("registerTokenPrefixes", () => {
  beforeAll(() => {
    expect(scrubFreeText(LEASE).text).toBe(LEASE);
    registerTokenPrefixes([
      { prefix: "zed-", length: 20 },
      { prefix: "acme_", length: 70 },
    ]);
  });

  // admits: integration: a writer that scrubs with the built-in table only, so a registered token
  // still reaches the terminal through an error.
  test("a registered token is redacted in an ErisError and its failure block", () => {
    const error = ErisError.operational("lease-expired", {
      what: `lease ${LEASE} expired`,
      fix: `acme renew --handle ${HANDLE}`,
    });
    expect(error.what).toBe("lease <redacted:custom-token> expired");
    const block = renderFailureBlock(error, { erisHome: "/home/.eris" });
    expect(block).toContain("ERROR lease <redacted:custom-token> expired\n");
    expect(block).toContain("fix: acme renew --handle <redacted:custom-token>\n");
  });

  // admits: algorithmic: a registered shape stranding a token's head or tail, splitting a nested
  // shorter shape, or shipping a value set on it; regex behaviour has no type.
  test.each([
    ["acme_service_token=hunter2hunter2", "acme_service_token=<redacted:assignment>"],
    [`${LEASE}TAIL99`, "<redacted:custom-token>"],
    [`${LEASE}PASSWORD=hunter2hunter2`, "<redacted:custom-token>=<redacted:assignment>"],
    [`API_TOKEN=${LEASE}`, "API_TOKEN=<redacted:assignment>"],
    [`Authorization: Bearer ${LEASE}`, "Authorization: Bearer <redacted:auth-header>"],
    [`acme_${ORG}_${"A".repeat(19)}${HANDLE}`, "<redacted:custom-token>"],
    [`acme_${ORG}_ab-sk-${"x".repeat(37)}`, "<redacted:custom-token>"],
    [`acme_${ORG}_${SHORT_SLACK}_${SHORT_GH}_TAIL99`, "<redacted:custom-token>"],
    [`${LEASE}${SHORT_GH}_TAIL99`, "<redacted:custom-token>"],
    [`zed-${"a".repeat(21)}${SHORT_GH}_TAIL99`, "<redacted:custom-token>"],
    [`${"0a".repeat(32)}${LEASE}`, "<redacted:assignment><redacted:custom-token>"],
    [`${LEASE}: not found`, "<redacted:custom-token>: not found"],
    [`${LEASE}="hunter2 X9"`, '<redacted:custom-token>="<redacted:assignment>"'],
    [`acme_${"platform_".repeat(8)}token=<value>`, "<redacted:custom-token>=<value>"],
  ])("%s", (raw, text) => {
    expect(fixedPoint(raw)).toBe(text);
  });

  // admits: algorithmic: catastrophic backtracking on long runs with registered prefixes and markers;
  // linear-time regex execution is invisible to static types.
  test.each([
    (k: number) => `acme_${"a".repeat(69)}!`.repeat(800 * k),
    (k: number) => `acme_${ORG}_${SHORT_SLACK}_${SHORT_GH}_TAIL99 `.repeat(600 * k),
  ])("a 60 KB adversarial registered-prefix input scrubs in linear time (%#)", (build) => {
    expectLinearTime(build, scrubFreeText);
  });

  // admits: algorithmic: a registered shape cutting a credential a built-in class takes whole, so
  // registering a prefix prints more than registering none; regex interplay has no type.
  test.each([
    `Bearer ${LEASE}.hunter2X9`,
    `Bearer ${LEASE}hunter2X9: expired`,
    `Bearer hunter2X9.${LEASE}`,
    `sk-hunter2X9${LEASE}`,
    `acme_${"platform_".repeat(8)}password=hunter2X9`,
    `zed-production-payments-database-password=hunter2X9`,
    `acme_${"platform_".repeat(8)}token=<value>hunter2X9`,
  ])("never ships what the built-in classes redact: %s", (raw) => {
    expect(fixedPoint(raw)).not.toContain("hunter2X9");
  });

  // admits: algorithmic: a consumer rule whose marker hands another class a boundary it lacked, so
  // the first scrub leaks and the second redacts; regex interplay has no type.
  test("any concatenation with registered tokens scrubs to a fixed point", () => {
    const fragment = fc.constantFrom(
      LEASE, HANDLE, "acme_", "zed-", GITHUB_TOKEN_A, AWS_EXAMPLE_KEY, JWT_HS256,
      `sib_${ORG}_${"A".repeat(43)}`, `sk${"-ant-"}${"a".repeat(26)}`,
      "Authorization: Basic ", "Bearer ", "postgres://user:", "@db.example.com/app", "API_TOKEN=",
      "<value>", "<", ">", '"', "`", ":", ".", " ", "TAIL99", "a".repeat(40),
    );
    fc.assert(
      fc.property(fc.array(fragment, { minLength: 1, maxLength: 8 }), (parts) => {
        const once = scrubFreeText(parts.join("")).text;
        const twice = scrubFreeText(once);
        return twice.text === once && twice.redactions.length === 0;
      }),
      { numRuns: 1000, seed: 16 },
    );
  });

  // admits: algorithmic: a malformed entry accepted as a pattern that matches prose, or a valid one
  // beside it registered by a call that threw; the type is only `string` and `number`.
  test.each([
    { prefix: "x", length: 43 },
    { prefix: "bad.*_", length: 43 },
    { prefix: "bare", length: 43 },
    { prefix: "short_", length: 8 },
    { prefix: "huge_", length: 5_000 },
    { prefix: "part_", length: 20.5 },
  ])("refuses $prefix / $length and registers nothing", (entry) => {
    const other = `other_${"c".repeat(20)}`;
    expect(() => registerTokenPrefixes([{ prefix: "other_", length: 20 }, entry])).toThrow(/entry 1/);
    expect(scrubFreeText(other).text).toBe(other);
  });
});
