import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { type DstObligationEntry, DST_OBLIGATION_SUITES, dstRegressionSeeds, parseDstRegressions, runValueConservationReport } from "../src/testing/dst/obligations/index";
import { assertDstIssuePayload, dstIssuePayload } from "../scripts/dst/issue";
import { fileDstIssue } from "../scripts/dst/file-issue";

const corpus = parseDstRegressions(JSON.parse(readFileSync(join(import.meta.dirname, "..", "dst-regressions.json"), "utf8")));

describe("dst-regressions.json", () => {
  // admits: a seed that stops passing, or a corpus entry no suite reads, would go unnoticed while the attestation reports a clean run
  it.each(DST_OBLIGATION_SUITES.map((suite): [string, DstObligationEntry] => [suite.name, suite]))(
    "%s runs every corpus seed first and passes them all",
    (name, suite) => {
      const seeds = dstRegressionSeeds(corpus, name);
      expect(seeds.length).toBeGreaterThan(0);
      const [result] = suite.attest({ seed: 1, count: 1, regressionSeeds: seeds }).results;
      expect(result?.status).toBe("pass");
      expect(result?.regressionSeedsPassed).toEqual(seeds);
    },
  );

  // admits: a corpus keyed by a renamed suite would be read by nothing and pass vacuously
  it("names only suites that exist", () => {
    const known = new Set(DST_OBLIGATION_SUITES.map(({ name }) => name));
    expect(Object.keys(corpus.suites).filter((name) => !known.has(name))).toEqual([]);
  });

  // admits: a corrupt corpus must fail loudly, not run fewer seeds
  it.each([
    ["a wrong schema", { schema: "x", suites: {} }],
    ["a repeated seed", { schema: "dst-regressions@1", suites: { a: [{ seed: 1, invariant: "i" }, { seed: 1, invariant: "i" }] } }],
    ["a negative seed", { schema: "dst-regressions@1", suites: { a: [{ seed: -1, invariant: "i" }] } }],
    ["a seed with no invariant", { schema: "dst-regressions@1", suites: { a: [{ seed: 1 }] } }],
  ])("refuses %s", (_name, value) => {
    expect(() => parseDstRegressions(value)).toThrow(/dst-regressions\.json/);
  });
});

describe("[DST] issue filing", () => {
  const found = runValueConservationReport({ seed: 1, count: 250, mode: "rounding-bug" }).shrunkCounterexample!;
  const payload = dstIssuePayload({ suite: "value-conservation", kind: "value-conservation", mode: "rounding-bug", commitSha: "a".repeat(40), seedStart: 1, seedCount: 250, found });

  // admits: an issue without the exact repro line or the shrunk trace cannot be acted on
  it("formats a deduplicated payload with the exact repro command", () => {
    assertDstIssuePayload(payload, found);
    expect(payload.title).toBe(`[DST] value-conservation:${found.invariantViolated}`);
    expect(payload.body).toContain(`\nDST_SEED=${found.seed} bun test --dst-seed=${found.seed}\n`);
  });

  // admits: a second night's failure must join the open issue, not open a duplicate
  it("comments on an open issue with the same title and creates one otherwise", async () => {
    const sent: Array<string> = [];
    const answer = (nodes: ReadonlyArray<unknown>) => async (_url: string, init: { body: string }) => {
      sent.push((JSON.parse(init.body) as { query: string }).query.split("(")[0]!.trim());
      return { ok: true, status: 200, json: async () => ({ data: { issues: { nodes }, issueCreate: { issue: { identifier: "X-1" } }, commentCreate: { success: true } } }) };
    };
    const target = { apiKey: "k", teamId: "t" };
    expect(await fileDstIssue({ ...target, fetch: answer([{ id: "i", identifier: "X-9" }]) }, payload)).toEqual({ action: "commented", identifier: "X-9" });
    expect(await fileDstIssue({ ...target, fetch: answer([]) }, payload)).toEqual({ action: "created", identifier: "X-1" });
    expect(sent).toEqual(["query", "mutation", "query", "mutation"]);
  });
});
