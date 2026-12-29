/**
 * Splits `total` whole minor units over `weights` so the shares add up to `total` exactly: each share is
 * its floor, and the units left over go to the largest remainders, earlier legs first. The buggy split
 * rounds each share on its own, which loses or invents units whenever a share is not whole.
 */
export function allocate(total: number, weights: ReadonlyArray<number>, rounding: boolean): ReadonlyArray<number> {
  const sum = weights.reduce((acc, weight) => acc + weight, 0);
  if (sum === 0) return weights.map(() => 0);
  if (rounding) return weights.map((weight) => Math.round((total * weight) / sum));
  const scaled = weights.map((weight) => total * weight);
  const shares = scaled.map((value) => (value - (value % sum)) / sum);
  const left = total - shares.reduce((acc, share) => acc + share, 0);
  const order = scaled.map((value, index) => ({ index, rest: value % sum })).sort((a, b) => b.rest - a.rest || a.index - b.index);
  return shares.map((share, index) => share + (order.findIndex((entry) => entry.index === index) < left ? 1 : 0));
}
