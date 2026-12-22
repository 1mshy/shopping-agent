// The statistics the graders use. A percentile and a median are null for no values: a figure needs
// an n.

/** The nearest-rank percentile: the smallest value with at least `p`% of the values at or below. */
export function percentile(values: readonly number[], p: number): number | null {
  if (!(p > 0 && p <= 100)) throw new RangeError(`not a percentile: ${p}`);
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.ceil((p / 100) * sorted.length) - 1] ?? null;
}

/** The middle value, or the mean of the two middle values. */
export function median(values: readonly number[]): number | null {
  const sorted = [...values].sort((a, b) => a - b);
  const high = sorted[Math.floor(sorted.length / 2)];
  if (high === undefined) return null;
  if (sorted.length % 2 === 1) return high;
  return ((sorted[sorted.length / 2 - 1] as number) + high) / 2;
}

/**
 * The exact one-sided 97.5% lower limit for a simple random sample without replacement: the least
 * number of right units among `units` for which a sample of `n` holds at least `right` of them with
 * a probability above 0.025. Integers throughout, so nothing is rounded.
 */
export function lowerLimit(units: number, n: number, right: number): number {
  const choose = (a: number, b: number): bigint => {
    let out = 1n;
    for (let i = 1; i <= b; i++) out = (out * BigInt(a - b + i)) / BigInt(i);
    return out;
  };
  const samples = choose(units, n);
  /** With `k` right units in the run: whether the samples with at least `right` are over 1 in 40. */
  const likely = (k: number): boolean => {
    const wrong = units - k;
    let i = Math.max(right, n - wrong);
    if (i > Math.min(n, k)) return false;
    let term = choose(k, i) * choose(wrong, n - i);
    let sum = 0n;
    for (; i <= Math.min(n, k); i++) {
      sum += term;
      term = (term * BigInt((k - i) * (n - i))) / BigInt((i + 1) * (wrong - n + i + 1));
    }
    return sum * 40n > samples;
  };
  // More right units make a sample with many right ones likelier, so the least is found by halves.
  let low = right;
  let high = units - (n - right);
  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    if (likely(middle)) high = middle;
    else low = middle + 1;
  }
  return low;
}

export const tally = (items: readonly string[]): Record<string, number> => {
  const out: Record<string, number> = {};
  for (const item of [...items].sort()) out[item] = (out[item] ?? 0) + 1;
  return out;
};
