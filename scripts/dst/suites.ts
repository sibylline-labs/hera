import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { type DstObligationEntry, DST_OBLIGATION_SUITES, type DstRegressionCorpus, parseDstRegressions } from "../../src/testing/dst/obligations/index.js";

const repoRoot = resolve(import.meta.dirname, "..", "..");

const privateDir = join(repoRoot, "src", "testing", "dst", "private");

function readCorpusFile(path: string): DstRegressionCorpus {
  return parseDstRegressions(JSON.parse(readFileSync(path, "utf8")));
}

/** `dst-regressions.json`, plus the corpus beside the private suites when this tree has them. */
export function readCorpus(): DstRegressionCorpus {
  const base = readCorpusFile(join(repoRoot, "dst-regressions.json"));
  const privatePath = join(privateDir, "dst-regressions.json");
  if (!existsSync(privatePath)) return base;
  const extra = readCorpusFile(privatePath);
  const shared = Object.keys(extra.suites).filter((name) => name in base.suites);
  if (shared.length > 0) throw new Error(`dst-regressions.json files both list ${shared.join(", ")}`);
  return { schema: base.schema, suites: { ...base.suites, ...extra.suites } };
}

/**
 * The public suites, plus the private ones when this tree has them. The private registry is looked up by
 * path at run time, so a tree without it (the public cut) still type-checks and runs.
 */
export async function loadSuites(): Promise<ReadonlyArray<DstObligationEntry>> {
  const privateRegistry = join(privateDir, "registry.ts");
  if (!existsSync(privateRegistry)) return DST_OBLIGATION_SUITES;
  const loaded = (await import(privateRegistry)) as { readonly PRIVATE_DST_OBLIGATION_SUITES: ReadonlyArray<DstObligationEntry> };
  return [...DST_OBLIGATION_SUITES, ...loaded.PRIVATE_DST_OBLIGATION_SUITES];
}
