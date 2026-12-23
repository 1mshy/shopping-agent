import { describe, expect, it } from 'vitest';
import { MODEL, planText, runOptions } from '../lib/args.ts';
import type { Batch } from '../lib/plan.ts';

const base = ['--run', 'j1-a', '--model', MODEL];

describe('the arguments of a run', () => {
  it('are a run and the one model the measurement is for; neither has a default', () => {
    expect(runOptions(base)).toEqual({
      ...{ run: 'j1-a', model: 'claude-haiku-5-5', capNanos: 500_000_000 },
      ...{ limit: Number.POSITIVE_INFINITY, dry: false },
    });
    expect(() => runOptions(['--run', 'j1-a'])).toThrow('--model');
    expect(() => runOptions(['--run', 'j1-a', '--model', 'claude-opus-5-6'])).toThrow('--model');
    expect(() => runOptions(['--model', MODEL])).toThrow('--run');
  });

  it('take a lower cap and refuse a higher one', () => {
    expect(runOptions([...base, '--cap-usd', '0.05']).capNanos).toBe(50_000_000);
    for (const cap of ['0.51', '0', '-1', 'x', 'Infinity']) {
      expect(() => runOptions([...base, `--cap-usd=${cap}`]), cap).toThrow('--cap-usd');
    }
  });

  it('take a whole number of batches and nothing they do not know', () => {
    expect(runOptions([...base, '--limit', '3', '--dry-run'])).toMatchObject({
      limit: 3,
      dry: true,
    });
    for (const limit of ['0', '1.5', 'x']) {
      expect(() => runOptions([...base, '--limit', limit]), limit).toThrow('--limit');
    }
    expect(() => runOptions([...base, '--held-out'])).toThrow();
  });
});

it('the plan in words counts batches and rows by part and prices them by size', () => {
  const batch = (part: Batch['part'], trial: number, n: number): Batch => ({
    ...{ key: `${part}#${trial}`, part, trial },
    ask: { name: 'x', brand: null, model: null, mustHave: [] },
    rows: Array.from({ length: n }, (_, i) => ({
      id: `${i}`,
      listing: { title: 't', brand: null, mpn: null, gtin: null, variant: {} },
    })),
  });
  const text = planText([batch('A', 1, 3), batch('A', 2, 3), batch('alone', 1, 1)], 500_000_000);
  expect(text).toContain('A: 2 batches in 2 trials, 1 a trial of 3 rows; projected USD 0.000842');
  expect(text).toContain(
    'alone: 1 batches in 1 trials, 1 a trial of 1 rows; projected USD 0.000258',
  );
  expect(text).toContain('3 batches in all, projected USD 0.001100; cap USD 0.500000');
});
