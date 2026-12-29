import type { DstCounterexample, DstMessage } from "../../src/testing/dst/index.js";

/** One suite's failure, as the nightly run reports it. */
export interface DstFailure {
  readonly suite: string;
  readonly kind: string;
  readonly mode: string;
  readonly commitSha: string;
  readonly seedStart: number;
  readonly seedCount: number;
  readonly found: DstCounterexample<DstMessage>;
  readonly runUrl?: string | undefined;
}

/** What `eris`-less tooling needs to file one issue: a dedup key, a title and a markdown body. */
export interface DstIssuePayload {
  readonly dedupKey: string;
  readonly title: string;
  readonly body: string;
}

/** One issue per suite and invariant: a second seed that trips the same invariant joins the first. */
export function dstDedupKey({ suite, found }: Pick<DstFailure, "suite" | "found">): string {
  return `${suite}:${found.invariantViolated}`;
}

/** The shrunk run as text: one line per step the minimal plan keeps. */
export function formatShrunkTrace(found: DstCounterexample<DstMessage>): string {
  const steps = found.minimalSteps.map(
    ({ step, actor, op, fault }) => `#${step} ${actor} ${op}${fault === undefined ? "" : ` [${fault}]`}`,
  );
  const events = found.trace.map(
    ({ atMs, kind, step, actor, node, op, attempt, copy }) =>
      `${String(atMs).padStart(7)}ms ${kind.padEnd(10)} step=${step} ${actor}/${node} ${op} attempt=${attempt}${copy === 0 ? "" : " duplicate"}`,
  );
  return [`Shrunk to ${steps.length} step(s):`, ...steps.map((line) => `  ${line}`), "", "Trace of the shrunk run:", ...events].join("\n");
}

/** The line to add to `dst-regressions.json` so the seed runs first from now on. */
export function regressionCorpusLine({ suite, found }: Pick<DstFailure, "suite" | "found">): string {
  return `"${suite}": [..., { "seed": ${found.seed}, "invariant": "${found.invariantViolated}" }]`;
}

export function dstIssuePayload(failure: DstFailure): DstIssuePayload {
  const { found } = failure;
  const dedupKey = dstDedupKey(failure);
  const body = [
    `The nightly deep fuzz found a counterexample in \`${failure.suite}\` (obligation \`${failure.kind}\`, mode \`${failure.mode}\`).`,
    "",
    `- Invariant: \`${found.invariantViolated}\``,
    `- Detail: ${found.detail}`,
    `- Seed: ${found.seed} (run covered ${failure.seedCount} seeds from ${failure.seedStart})`,
    `- Commit: \`${failure.commitSha}\``,
    ...(failure.runUrl === undefined ? [] : [`- Run: ${failure.runUrl}`]),
    "",
    "## Repro",
    "",
    "```sh",
    found.reproCommand,
    "```",
    "",
    "## Shrunk trace",
    "",
    "```text",
    formatShrunkTrace(found),
    "```",
    "",
    "## Keep it from coming back",
    "",
    `Add the seed to \`dst-regressions.json\`: \`${regressionCorpusLine(failure)}\`. It then runs first on every pull request.`,
    "",
    `<!-- dst-dedup: ${dedupKey} -->`,
  ].join("\n");
  return { dedupKey, title: `[DST] ${dedupKey}`, body };
}

/** Throws when a payload would file an issue a reader cannot act on: no exact repro line or no shrunk trace. */
export function assertDstIssuePayload(payload: DstIssuePayload, found: DstCounterexample<DstMessage>): void {
  const repro = `DST_SEED=${found.seed} bun test --dst-seed=${found.seed}`;
  const missing = [
    [payload.title.startsWith("[DST] "), "title starts with [DST]"],
    [found.reproCommand === repro, `reproCommand is exactly "${repro}"`],
    [payload.body.includes(`\n${repro}\n`), "body carries the repro command on its own line"],
    [payload.body.includes("Trace of the shrunk run:"), "body carries the shrunk trace"],
    [payload.body.includes(`<!-- dst-dedup: ${payload.dedupKey} -->`), "body carries the dedup marker"],
  ].filter(([ok]) => ok !== true);
  if (missing.length > 0) throw new Error(`[DST] issue payload fails: ${missing.map(([, what]) => what).join("; ")}`);
}
