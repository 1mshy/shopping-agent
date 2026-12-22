// The exact two-sided 95% limits of a proportion (Clopper and Pearson, 1934), by bisection on the
// binomial tail. For rows that are all judged, where the unknown is the judge's rate on further rows
// of the kind; the limit of a sample drawn from a finite run is `lowerLimit` in evals/search.

const TAIL = 0.025;

/** P(X <= k) for X binomial (n, p). */
export function binomialCdf(k: number, n: number, p: number): number {
  if (k >= n) return 1;
  if (p <= 0) return 1;
  if (p >= 1) return 0;
  let sum = 0;
  let logChoose = 0;
  for (let i = 0; i <= k; i++) {
    if (i > 0) logChoose += Math.log(n - i + 1) - Math.log(i);
    sum += Math.exp(logChoose + i * Math.log(p) + (n - i) * Math.log1p(-p));
  }
  return Math.min(1, sum);
}

function upper(k: number, n: number): number {
  if (k === n) return 1;
  let low = 0;
  let high = 1;
  for (let i = 0; i < 60; i++) {
    const middle = (low + high) / 2;
    if (binomialCdf(k, n, middle) > TAIL) low = middle;
    else high = middle;
  }
  return high;
}

export interface Proportion {
  readonly k: number;
  readonly n: number;
  /** Null with no rows: a figure needs an n. */
  readonly rate: number | null;
  readonly low: number | null;
  readonly high: number | null;
}

export function proportion(k: number, n: number): Proportion {
  if (!Number.isInteger(k) || !Number.isInteger(n) || k < 0 || k > n) {
    throw new RangeError(`not a count of ${n}: ${k}`);
  }
  if (n === 0) return { k, n, rate: null, low: null, high: null };
  return { k, n, rate: k / n, low: k === 0 ? 0 : 1 - upper(n - k, n), high: upper(k, n) };
}
