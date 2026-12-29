// The plan takes each batch's order from the search (lib/selection.ts). No test here says what that
// order is: it is the pipeline's to change.
import { afterAll, describe, expect, it } from 'vitest';
import type { BRow } from '../lib/candidates.ts';
import { loadPlan } from '../lib/files.ts';
import { type Frozen, freeze } from '../lib/freeze.ts';
import { planBatches } from '../lib/plan.ts';
import { decide } from '../lib/rows.ts';
import { openSelection, type Select } from '../lib/selection.ts';
import { B, CANDIDATES, three } from './fixtures.ts';

const ask = { name: 'Acme ZX4400 Blender', brand: 'Acme', model: 'ZX4400', mustHave: [] };
const listing = (title: string) => ({ title, brand: 'Acme', mpn: null, gtin: null, variant: {} });
const b = (id: string, part: BRow['part']): BRow => ({
  ...{ id, askId: 'x', ask, listing: listing(id), gold: 'exact', part },
});
const frozen = freeze(CANDIDATES, three());
const none: Frozen = { ...frozen, rows: [], liveBatches: [] };
const order = async (rows: readonly BRow[], select: Select) =>
  (await planBatches(none, rows, select))[0]?.rows.map((r) => r.id);

describe('the order of a batch', () => {
  it('is the one the search gives, in every part that has one', async () => {
    const same: Select = async (_, rows) => rows.map((r) => r.id);
    const turned: Select = async (_, rows) => rows.map((r) => r.id).reverse();
    const plan = await planBatches(frozen, B, same);
    const back = await planBatches(frozen, B, turned);
    expect(back.map((p) => p.key)).toEqual(plan.map((p) => p.key));
    for (const [i, p] of plan.entries()) {
      expect(back[i]?.rows, p.key).toEqual([...p.rows].reverse());
    }
  });

  it('refuses a row the search would not send, of whatever kind', async () => {
    const rows = [b('u', 'unknown'), b('o', 'opened'), b('r', 'rules_exact')];
    expect(await order(rows, async () => ['r', 'u', 'o'])).toEqual(['r', 'u', 'o']);
    await expect(order(rows, async () => ['u', 'r'])).rejects.toThrow('o: no search sends it');
    await expect(order(rows, async () => ['u', 'o'])).rejects.toThrow('r: no search sends it');
    await expect(planBatches(frozen, [], async () => [])).rejects.toThrow('no search sends it');
  });
});

describe('the search’s own selection', () => {
  const search = openSelection();
  afterAll(() => search.close());
  const row = (id: string, title: string) => ({ id, listing: listing(title) });

  it('leaves out what the rules reject, and sends what they call exact by the title', async () => {
    const rows = [
      row('one', 'Acme ZX4400 V2'),
      row('two', 'Acme ZX4400 Blender'),
      row('three', 'Acme Blender'),
    ];
    expect(rows.map((r) => decide(ask, r.listing).relation)).toEqual([
      'other_model',
      'exact',
      'unknown',
    ]);
    expect([...(await search.select(ask, rows))].sort()).toEqual(['three', 'two']);
    expect(await search.select(ask, rows.slice(0, 1))).toEqual([]);
  });

  it('keeps one search apart from the next, the same rows included', async () => {
    const rows = [row('one', 'Acme Blender'), row('two', 'Acme Blender, large')];
    const first = await search.select(ask, rows);
    expect([...first].sort()).toEqual(['one', 'two']);
    expect(await search.select(ask, rows)).toEqual(first);
  });

  it('refuses a batch larger than a search reads', async () => {
    const rows = Array.from({ length: 100 }, (_, i) => row(`r${i}`, 'Acme Blender'));
    await expect(search.select(ask, rows)).rejects.toThrow('did not read the rows');
  });

  it('takes the ask whose must-have is longer than a planner writes', async () => {
    const long = B.filter((r) => r.askId === 'kobra-3-max-v2-combo-de');
    const sent = await search.select((long[0] as BRow).ask, long);
    expect([...sent].sort()).toEqual(long.map((r) => r.id).sort());
  });
});

describe('the plan of the frozen rows', () => {
  it('holds every row it should, set B and the live batches in the search’s order', async () => {
    const { frozen, b, planned } = await loadPlan();
    const count = (part: string) =>
      planned.filter((p) => p.part === part && p.trial === 1).flatMap((p) => p.rows).length;
    expect([count('A'), count('alone'), count('B')]).toEqual([180, 180, 175]);
    expect(count('live')).toBe(frozen.liveBatches.flatMap((l) => l.pairs).length);

    const live = new Map(frozen.rows.map((r) => [r.id, r]));
    const search = openSelection();
    try {
      for (const p of planned.filter((x) => x.trial === 1 && ['B', 'live'].includes(x.part))) {
        // The rows in read order: the snapshots' for set B, the recorded one for a live batch.
        const read =
          p.part === 'B'
            ? b.filter((r) => `B/${r.askId}#1` === p.key)
            : (frozen.liveBatches.find((l) => `live/${l.key}#1` === p.key)?.pairs ?? []).flatMap(
                (id) => live.get(id) ?? [],
              );
        expect(read, p.key).toHaveLength(p.rows.length);
        expect(await search.select(p.ask, read), p.key).toEqual(p.rows.map((r) => r.id));
      }
    } finally {
      await search.close();
    }
    // The work: the plan asks the real search for the order of every batch, and the test asks it again
    // for each of set B and of the live ones. A second or two on a quiet machine; 70 s was seen at a
    // load of 335.
  }, 240_000);
});
