/**
 * `dst-regressions@1`: the checked-in corpus of seeds that exposed a bug before. A suite runs them ahead
 * of its fresh seeds, so a bug that comes back fails on the seed that found it, not on a lucky draw.
 * Pure JavaScript: the caller reads the file and hands the parsed JSON here.
 */
export interface DstRegressionSeed {
  readonly seed: number;
  /** The invariant the seed tripped when the bug was open. */
  readonly invariant: string;
}

export interface DstRegressionCorpus {
  readonly schema: "dst-regressions@1";
  /** Seeds per suite name, in the order they run. */
  readonly suites: Readonly<Record<string, ReadonlyArray<DstRegressionSeed>>>;
}

function fail(message: string): never {
  throw new Error(`dst-regressions.json: ${message}`);
}

/** Checks the shape of a parsed corpus and answers it. A seed listed twice for one suite is refused. */
export function parseDstRegressions(value: unknown): DstRegressionCorpus {
  const root = value as { readonly schema?: unknown; readonly suites?: unknown } | null;
  if (root === null || typeof root !== "object" || root.schema !== "dst-regressions@1") fail('schema must be "dst-regressions@1"');
  const suites = root.suites as Record<string, unknown> | null;
  if (suites === null || typeof suites !== "object" || Array.isArray(suites)) fail("suites must be an object");
  for (const [name, list] of Object.entries(suites)) {
    if (!Array.isArray(list)) fail(`suites.${name} must be an array`);
    const seen = new Set<number>();
    for (const entry of list as ReadonlyArray<Partial<DstRegressionSeed> | null>) {
      const { seed, invariant } = entry ?? {};
      if (typeof seed !== "number" || !Number.isInteger(seed) || seed < 0) fail(`suites.${name} holds a seed that is not a non-negative integer`);
      if (typeof invariant !== "string" || invariant === "") fail(`suites.${name} seed ${seed} needs an invariant`);
      if (seen.has(seed)) fail(`suites.${name} lists seed ${seed} twice`);
      seen.add(seed);
    }
  }
  return root as DstRegressionCorpus;
}

/** The seeds of one suite, in corpus order. A suite the corpus does not name has none. */
export function dstRegressionSeeds(corpus: DstRegressionCorpus, suite: string): ReadonlyArray<number> {
  return (corpus.suites[suite] ?? []).map(({ seed }) => seed);
}
