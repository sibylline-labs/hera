/** A statement or frame is hot when it reaches either bound. */
export interface HeraSqlCostThresholds {
  readonly rowsRead?: number | undefined
  readonly rowsWritten?: number | undefined
}

export const HERA_SQL_COST_DEFAULTS = { rowsRead: 250, rowsWritten: 50 } as const
