// The two statistics the graders use. Both are null for no values: a figure needs an n.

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

export const tally = (items: readonly string[]): Record<string, number> => {
  const out: Record<string, number> = {};
  for (const item of [...items].sort()) out[item] = (out[item] ?? 0) + 1;
  return out;
};
