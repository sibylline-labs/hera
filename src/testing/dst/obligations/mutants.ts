import type { DstObligationEntry } from "./registry.js";
import type { ObligationRunOptions } from "./shared/attestation.js";

/**
 * Why a suite's mutants do not prove it can fail: none is declared, one passes, or one fails on another
 * invariant than the one it names. An empty answer is the only pass.
 */
export function checkDstMutants(
  entry: Pick<DstObligationEntry, "name" | "mutants">,
  options: ObligationRunOptions,
): ReadonlyArray<string> {
  if (entry.mutants.length === 0) return [`${entry.name} declares no mutant`];
  return entry.mutants.flatMap(({ name, invariant, report }) => {
    const found = report(options).shrunkCounterexample;
    if (found === undefined) return [`${entry.name}: mutant ${name} passed, expected ${invariant}`];
    if (found.invariantViolated !== invariant) {
      return [`${entry.name}: mutant ${name} tripped ${found.invariantViolated}, expected ${invariant}`];
    }
    return [];
  });
}
