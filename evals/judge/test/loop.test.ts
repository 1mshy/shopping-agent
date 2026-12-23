import { describe, expect, it } from 'vitest';
import { overProjection, runBatches } from '../lib/loop.ts';
import type { Batch } from '../lib/plan.ts';
import { type BatchRecord, WORST_BATCH_NANOS } from '../lib/step.ts';
import { record } from './fixtures.ts';

const batches = (n: number): Batch[] =>
  Array.from({ length: n }, (_, i) => ({
    key: `A/x${i}#1`,
    part: 'A',
    trial: 1,
    ask: { name: 'x', brand: null, model: null, mustHave: [] },
    rows: [
      { id: `r${i}`, listing: { title: 't', brand: null, mpn: null, gtin: null, variant: {} } },
      { id: `s${i}`, listing: { title: 't', brand: null, mpn: null, gtin: null, variant: {} } },
    ],
  }));

function run(
  n: number,
  o: Partial<Parameters<typeof runBatches>[0]> & { cost?: number | null; failed?: boolean } = {},
) {
  const written: BatchRecord[] = [];
  const { cost = 400_000, failed = false, ...options } = o;
  const end = runBatches({
    todo: batches(n),
    before: [],
    openBatches: 0,
    probes: [],
    start: () => {},
    probeReserveNanos: 10_000_000,
    capNanos: 500_000_000,
    limit: Number.POSITIVE_INFINITY,
    judge: async (b) =>
      record({
        key: b.key,
        rows: b.rows.map((r) => r.id),
        costNanos: cost,
        ...(failed ? { status: 'failed', verdicts: {} } : {}),
      }),
    write: (r) => written.push(r),
    ...options,
  });
  return end.then((e) => ({ ...e, written: written.length }));
}

describe('the run', () => {
  it('sends every batch and books what each cost', async () => {
    expect(await run(5)).toEqual({
      stopped: 'done',
      spentNanos: 2_000_000,
      started: 5,
      written: 5,
    });
  });

  it('stops before the batch that could pass the cap', async () => {
    // Two batches spend 0.8M; a third could take the total to 0.8M and the worst case.
    const capNanos = WORST_BATCH_NANOS + 799_999;
    expect(await run(5, { capNanos })).toMatchObject({ stopped: 'cap', started: 2, written: 2 });
    expect(await run(5, { capNanos: capNanos + 1 })).toMatchObject({ stopped: 'cap', started: 3 });
  });

  it('starts nothing when the first could pass it', async () => {
    expect(await run(1, { capNanos: WORST_BATCH_NANOS - 1 })).toMatchObject({ started: 0 });
  });

  it('books an unknown cost at its worst case', async () => {
    const end = await run(2, { cost: null });
    expect(end.spentNanos).toBe(2 * WORST_BATCH_NANOS);
  });

  it('counts what earlier invocations and every probe spent', async () => {
    const before = [record({ key: 'A/y#1', rows: ['y'], costNanos: null })];
    const end = await run(1, { before, probes: [500_000, null] });
    expect(end.spentNanos).toBe(500_000 + 10_000_000 + WORST_BATCH_NANOS + 400_000);
  });

  it('stops after the first three when they cost over twice the projection', async () => {
    // Two rows a batch: 478,000 nano-dollars projected.
    expect(await run(5, { cost: 956_000 })).toMatchObject({ stopped: 'done', started: 5 });
    expect(await run(5, { cost: 956_001 })).toMatchObject({
      stopped: 'over_projection',
      started: 3,
    });
  });

  it('does not go on from such a smoke when it is started again', async () => {
    const before = [0, 1, 2].map((i) =>
      record({ key: `A/z${i}#1`, rows: ['a', 'b'], costNanos: 1_000_000 }),
    );
    expect(overProjection(before)).toBe(true);
    expect(await run(5, { before })).toMatchObject({ stopped: 'over_projection', started: 0 });
    expect(overProjection(before.slice(1))).toBe(false);
  });

  it('takes an unknown cost in the smoke for its worst', () => {
    const before = [0, 1, 2].map((i) =>
      record({ key: `A/z${i}#1`, rows: ['a', 'b'], costNanos: i === 0 ? null : 1 }),
    );
    expect(overProjection(before)).toBe(true);
  });

  it('does not take the hold on a call without a reply for a cost over the projection', async () => {
    // What the harness books for a failed call: all the output it might have been billed.
    const lost = (i: number) =>
      record({
        ...{ key: `A/z${i}#1`, rows: ['a', 'b'], status: 'failed', verdicts: {} },
        costNanos: 2_100_000,
      });
    const before = [0, 1, 2].map(lost);
    expect(overProjection(before)).toBe(false);
    expect(await run(5, { before })).toMatchObject({ stopped: 'done', started: 5 });
    // The first three that were answered are the smoke.
    expect(await run(5, { before, cost: 956_001 })).toMatchObject({
      stopped: 'over_projection',
      started: 3,
    });
  });

  it('starts no more than the limit', async () => {
    expect(await run(5, { limit: 3 })).toMatchObject({ stopped: 'limit', started: 3 });
  });

  it('stops at three failed batches in a row', async () => {
    expect(await run(9, { failed: true })).toMatchObject({ stopped: 'failing', started: 3 });
  });
});
