import { describe, expect, it } from 'vitest';
import { binomialCdf, proportion } from '../lib/limits.ts';

describe('the exact limits', () => {
  // The two-sided 95% Clopper-Pearson limits as printed in the usual tables.
  it.each([
    [0, 10, 0, 0.3085],
    [1, 10, 0.0025, 0.445],
    [5, 10, 0.1871, 0.8129],
    [10, 10, 0.6915, 1],
    [4, 20, 0.0573, 0.4366],
    [10, 100, 0.049, 0.1762],
  ])('%i of %i', (k, n, low, high) => {
    const p = proportion(k, n);
    expect(p.low).toBeCloseTo(low, 4);
    expect(p.high).toBeCloseTo(high, 4);
  });

  it('is the closed form with none', () => {
    for (const n of [20, 60, 89, 120]) {
      expect(proportion(0, n).high).toBeCloseTo(1 - 0.025 ** (1 / n), 9);
    }
  });

  it('mirrors', () => {
    const [a, b] = [proportion(7, 40), proportion(33, 40)];
    expect(a.low).toBeCloseTo(1 - (b.high as number), 9);
    expect(a.high).toBeCloseTo(1 - (b.low as number), 9);
  });

  it('leaves 2.5% in each tail', () => {
    const p = proportion(3, 120);
    expect(binomialCdf(3, 120, p.high as number)).toBeCloseTo(0.025, 9);
    expect(1 - binomialCdf(2, 120, p.low as number)).toBeCloseTo(0.025, 9);
  });

  it('has no figure without rows, and refuses what is no count', () => {
    expect(proportion(0, 0)).toEqual({ k: 0, n: 0, rate: null, low: null, high: null });
    for (const [k, n] of [
      [2, 1],
      [-1, 3],
      [0.5, 3],
    ] as const) {
      expect(() => proportion(k, n)).toThrow(RangeError);
    }
  });
});
