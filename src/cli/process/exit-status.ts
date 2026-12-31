import { constants } from "node:os";

/** What a child's `close` event says: its exit code, or `128 + n` and the name of signal `n` that ended it. */
export function exitStatus(
  code: number | null,
  signal: NodeJS.Signals | null,
): { readonly exitCode: number; readonly signal?: NodeJS.Signals } {
  return signal === null ? { exitCode: code ?? 1 } : { exitCode: 128 + constants.signals[signal], signal };
}
