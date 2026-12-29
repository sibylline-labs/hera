/**
 * A re-entrant hold: `held()` is true while any `during(run)` or `duringSync(run)` is in flight, and
 * each hold is released when its `run` settles, even on a throw. The DO spine uses one to know it is
 * inside an alarm pass (the lazy-init guard), one to defer slot syncs while `runCompositePass` runs,
 * and one to know a creating door is running.
 */
export function createHold(): {
  readonly held: () => boolean
  readonly during: <A>(run: () => Promise<A>) => Promise<A>
  readonly duringSync: <A>(run: () => A) => A
} {
  let depth = 0
  return {
    held: () => depth > 0,
    during: async (run) => {
      depth += 1
      try {
        return await run()
      } finally {
        depth -= 1
      }
    },
    duringSync: (run) => {
      depth += 1
      try {
        return run()
      } finally {
        depth -= 1
      }
    },
  }
}
