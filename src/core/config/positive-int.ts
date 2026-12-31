/**
 * Plain numeric env values: a positive whole number, or the code's default.
 *
 * Invariants:
 *  - A value that is not a positive whole number in ASCII digits answers the fallback, so a typo in
 *    an env value never turns a bound into zero, `NaN` or no bound at all. Nothing is trimmed.
 *  - Neither a value nor its milliseconds may pass `Number.MAX_SAFE_INTEGER`; one that does answers
 *    the fallback.
 *  - The fallback is the code's own constant and is returned unchecked.
 *  - This module imports nothing.
 */

/** `raw` as a positive safe integer whose product with `scale` is one too, times `scale`. */
function scaled(raw: string | undefined, fallback: number, scale: number): number {
  const n = raw !== undefined && /^[0-9]+$/.test(raw) ? Number(raw) : 0;
  return (n > 0 && Number.isSafeInteger(n * scale) ? n : fallback) * scale;
}

/** A positive whole number, or `fallback` when `raw` is unset or anything else. */
export function positiveInt(raw: string | undefined, fallback: number): number {
  return scaled(raw, fallback, 1);
}

/** `raw` in whole seconds, answered in milliseconds; `fallbackSeconds` is in seconds too. */
export function positiveSecondsMs(raw: string | undefined, fallbackSeconds: number): number {
  return scaled(raw, fallbackSeconds, 1_000);
}
