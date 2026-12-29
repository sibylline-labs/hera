import type {
  HeraSqlCostOptions,
  HeraSqlCostSample,
  HeraSqlCostThresholds,
} from "../../server/durable-object/index.js";

export interface TestSqlCostTotals {
  readonly rowsRead: number;
  readonly rowsWritten: number;
}

/** What `HeraTest.sqlCost()` returns: pass `options` as a Durable Object's `sqlCost`. */
export interface TestSqlCost {
  readonly options: HeraSqlCostOptions;
  /** Every sample, statements and frames, in the order the meter made them. */
  readonly samples: () => ReadonlyArray<HeraSqlCostSample>;
  /** Statement samples only: one per `exec` / `query`. */
  readonly statements: () => ReadonlyArray<HeraSqlCostSample>;
  /** Summed over statements, so a frame's own sample is not counted twice. */
  readonly totals: () => TestSqlCostTotals;
  readonly reset: () => void;
}

/**
 * A SQL-cost collector for Durable Object tests. Under the in-memory harness `rowsRead` is the rows a
 * statement returned (`node:sqlite` exposes no scanned-row count); on workerd it is the rows scanned.
 */
export function makeTestSqlCost(options?: {
  readonly thresholds?: HeraSqlCostThresholds | (() => HeraSqlCostThresholds) | undefined;
}): TestSqlCost {
  const recorded: Array<HeraSqlCostSample> = [];
  const statements = () => recorded.filter((sample) => sample.kind === "statement");
  return {
    options: {
      thresholds: options?.thresholds,
      observe: (sample) => {
        recorded.push(sample);
      },
    },
    samples: () => [...recorded],
    statements,
    totals: () =>
      statements().reduce<TestSqlCostTotals>(
        (sum, sample) => ({
          rowsRead: sum.rowsRead + sample.rowsRead,
          rowsWritten: sum.rowsWritten + sample.rowsWritten,
        }),
        { rowsRead: 0, rowsWritten: 0 },
      ),
    reset: () => {
      recorded.length = 0;
    },
  };
}

/**
 * `@sibylline-labs/hera/testing/sql-cost` namespace: the SQL-cost collector alone. It imports nothing from
 * `node:*` or `cloudflare:workers`, so a workerd fixture can use it where the DO harness subpath cannot load.
 */
export const HeraTest = {
  sqlCost: makeTestSqlCost,
  makeTestSqlCost,
} as const;
