/**
 * The DST corpus and nightly fuzz.
 *
 *   bun scripts/dst.ts regressions                run every suite's corpus seeds first, as a pull request does
 *   bun scripts/dst.ts nightly [--seeds 10000] [--start N] [--suite NAME] [--out DIR]
 *   bun scripts/dst.ts file --from FILE [--dry-run]   file (or, dry, print) the [DST] issues a nightly wrote
 *   bun scripts/dst.ts suites                     the suite names of this tree, as JSON
 *   bun scripts/dst.ts file-dry-run               run a known-buggy suite and check the issue it would file
 *
 * `file` reads LINEAR_API_KEY and LINEAR_TEAM_ID; with `--dry-run` it reads neither and sends nothing.
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DST_MAX_SEED } from "../src/testing/dst/index.js";
import { checkDstMutants, dstRegressionSeeds, runValueConservationReport } from "../src/testing/dst/obligations/index.js";
import { fileDstIssue } from "./dst/file-issue.js";
import { assertDstIssuePayload, type DstFailure, type DstIssuePayload, dstIssuePayload } from "./dst/issue.js";
import { loadSuites, readCorpus } from "./dst/suites.js";

const DEFAULT_SEEDS = 10_000;
/** Seeds each mutant gets to fail in. */
const MUTANT_SEEDS = 500;
const DAY_MS = 86_400_000;

function flag(name: string): string | undefined {
  const index = process.argv.indexOf(`--${name}`);
  return index < 0 ? undefined : process.argv[index + 1];
}

const commitSha = process.env["GITHUB_SHA"] ?? "0".repeat(40);
const runUrl =
  process.env["GITHUB_RUN_ID"] === undefined
    ? undefined
    : `${process.env["GITHUB_SERVER_URL"]}/${process.env["GITHUB_REPOSITORY"]}/actions/runs/${process.env["GITHUB_RUN_ID"]}`;

/** Each night covers a different stretch of seeds: a run is deterministic, so the same range twice finds nothing new. */
function nightlyStart(count: number): number {
  return 1 + ((Math.floor(Date.now() / DAY_MS) * count) % (DST_MAX_SEED - count));
}

async function regressions(): Promise<number> {
  const corpus = readCorpus();
  let failed = 0;
  for (const suite of await loadSuites()) {
    const seeds = dstRegressionSeeds(corpus, suite.name);
    const [result] = suite.attest({ seed: 1, count: 1, regressionSeeds: seeds, commitSha }).results;
    const ok = result?.status === "pass" && result.regressionSeedsPassed.length === seeds.length;
    console.log(`${ok ? "ok  " : "FAIL"} ${suite.name}: ${result?.regressionSeedsPassed.length ?? 0}/${seeds.length} regression seeds passed`);
    if (!ok) {
      failed += 1;
      console.log(`     repro: ${result?.shrunkCounterexample?.reproCommand ?? "no counterexample"} (${result?.shrunkCounterexample?.invariantViolated ?? "?"})`);
    }
  }
  for (const suite of await loadSuites()) {
    const failures = checkDstMutants(suite, { seed: 1, count: MUTANT_SEEDS, commitSha });
    console.log(`${failures.length === 0 ? "ok  " : "FAIL"} ${suite.name}: ${suite.mutants.length} mutant(s)`);
    for (const failure of failures) console.log(`     ${failure}`);
    if (failures.length > 0) failed += 1;
  }
  return failed === 0 ? 0 : 1;
}

async function nightly(): Promise<number> {
  const count = Number(flag("seeds") ?? DEFAULT_SEEDS);
  const start = Number(flag("start") ?? nightlyStart(count));
  const only = flag("suite");
  if (only !== undefined && !(await loadSuites()).some(({ name }) => name === only)) throw new Error(`no suite named ${only} in this tree`);
  const out = flag("out") ?? "dst-nightly";
  const corpus = readCorpus();
  const failures: Array<DstIssuePayload> = [];
  for (const suite of (await loadSuites()).filter(({ name }) => only === undefined || name === only)) {
    const report = suite.report({ seed: start, count, regressionSeeds: dstRegressionSeeds(corpus, suite.name) });
    const { shrunkCounterexample: found } = report;
    console.log(`${found !== undefined ? "FAIL" : report.status === "bounded" ? "BOUND" : "ok  "} ${suite.name}: ${report.seedsRun} seeds from ${start}, ${report.regressionSeedsPassed.length} regression seeds, ${Math.round(report.durationMs)}ms`);
    if (found === undefined) continue;
    const failure: DstFailure = { suite: suite.name, kind: suite.kind, mode: suite.mode, commitSha, seedStart: start, seedCount: count, found, runUrl };
    const payload = dstIssuePayload(failure);
    assertDstIssuePayload(payload, found);
    console.log(`\n${payload.title}\n${payload.body}\n`);
    failures.push(payload);
  }
  mkdirSync(out, { recursive: true });
  writeFileSync(join(out, "failures.json"), `${JSON.stringify(failures, null, 2)}\n`);
  return failures.length === 0 ? 0 : 1;
}

async function file(): Promise<number> {
  const from = flag("from");
  if (from === undefined) throw new Error("file needs --from <failures.json>");
  const payloads = JSON.parse(readFileSync(from, "utf8")) as ReadonlyArray<DstIssuePayload>;
  const dry = process.argv.includes("--dry-run");
  const apiKey = process.env["LINEAR_API_KEY"];
  const teamId = process.env["LINEAR_TEAM_ID"];
  if (!dry && (apiKey === undefined || teamId === undefined)) throw new Error("file needs LINEAR_API_KEY and LINEAR_TEAM_ID, or --dry-run");
  for (const payload of payloads) {
    if (dry || apiKey === undefined || teamId === undefined) console.log(`[dry run] would file or update:\n${payload.title}\n${payload.body}\n`);
    else console.log(`${payload.title}: ${JSON.stringify(await fileDstIssue({ apiKey, teamId }, payload))}`);
  }
  console.log(`${payloads.length} [DST] issue(s) ${dry ? "checked, none sent" : "filed"}`);
  return 0;
}

function fileDryRun(): number {
  const report = runValueConservationReport({ seed: 1, count: 250, mode: "rounding-bug" });
  const found = report.shrunkCounterexample;
  if (found === undefined) throw new Error("the rounding-bug fixture found no counterexample in 250 seeds: the failure path has nothing to file");
  const payload = dstIssuePayload({ suite: "value-conservation", kind: "value-conservation", mode: "rounding-bug", commitSha, seedStart: 1, seedCount: 250, found, runUrl });
  assertDstIssuePayload(payload, found);
  console.log(`[dry run] would file:\n${payload.title}\n${payload.body}`);
  return 0;
}

async function suites(): Promise<number> {
  console.log(JSON.stringify((await loadSuites()).map(({ name }) => name)));
  return 0;
}

const commands: Readonly<Record<string, () => Promise<number> | number>> = { regressions, nightly, suites, file, "file-dry-run": fileDryRun };
const run = commands[process.argv[2] ?? ""];
if (run === undefined) {
  console.error(`usage: bun scripts/dst.ts <${Object.keys(commands).join("|")}>`);
  process.exit(2);
}
process.exit(await run());
