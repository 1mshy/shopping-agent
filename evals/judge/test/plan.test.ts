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
    const opened = B.filter((r) => r.part !== 'rules_exact');
    const plan = await planBatches(frozen, opened, same);
    const back = await planBatches(frozen, opened, turned);
    expect(back.map((p) => p.key)).toEqual(plan.map((p) => p.key));
    for (const [i, p] of plan.entries()) {
      expect(back[i]?.rows, p.key).toEqual([...p.rows].reverse());
    }
  });

  it.each([
    ['before the first opened row', ['u', 'v', 'o', 'p'], ['u', 'v', 'r', 's', 'o', 'p']],
    ['wherever the search puts that one', ['o', 'u', 'p', 'v'], ['r', 's', 'o', 'u', 'p', 'v']],
  ])('puts the rows no search sends %s', async (_, sent, want) => {
    const rows = [
      b('r', 'rules_exact'),
      b('o', 'opened'),
      b('u', 'unknown'),
      b('s', 'rules_exact'),
      b('p', 'opened'),
      b('v', 'unknown'),
    ];
    expect(await order(rows, async () => sent)).toEqual(want);
  });

  it('puts them last where no row is opened, and alone where none is sent', async () => {
    const rows = [b('r', 'rules_exact'), b('u', 'unknown')];
    expect(await order(rows, async () => ['u'])).toEqual(['u', 'r']);
    expect(await order(rows.slice(0, 1), async () => [])).toEqual(['r']);
  });

  it('refuses a row the search would not send', async () => {
    const rows = [b('u', 'unknown'), b('o', 'opened')];
    await expect(order(rows, async () => ['u'])).rejects.toThrow('o: no search sends it');
    await expect(planBatches(frozen, [], async () => [])).rejects.toThrow('no search sends it');
  });
});

describe('the search’s own selection', () => {
  const search = openSelection();
  afterAll(() => search.close());
  const row = (id: string, title: string) => ({ id, listing: listing(title) });

  it('leaves out what the rules decide', async () => {
    const rows = [
      row('one', 'Acme ZX4400 V2'),
      row('two', 'Acme ZX4400 Blender'),
      row('three', 'Acme Blender'),
    ];
    const left = rows.filter((r) => decide(ask, r.listing).relation === 'unknown');
    expect(left.length).toBeLessThan(rows.length);
    expect(await search.select(ask, rows)).toEqual(left.map((r) => r.id));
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
    const want = long.filter((r) => r.part !== 'rules_exact').map((r) => r.id);
    expect([...sent].sort()).toEqual(want.sort());
  });
});

describe('the plan of the frozen rows', () => {
  it('holds every row it should, set B and the live batches in the search’s order', async () => {
    const { frozen, b, planned } = await loadPlan();
    const count = (part: string) =>
      planned.filter((p) => p.part === part && p.trial === 1).flatMap((p) => p.rows).length;
    expect([count('A'), count('alone'), count('B')]).toEqual([180, 180, 175]);
    expect(count('live')).toBe(frozen.liveBatches.flatMap((l) => l.pairs).length);

    const ours = new Set(b.filter((r) => r.part === 'rules_exact').map((r) => r.id));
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
        const sent = p.rows.map((r) => r.id).filter((id) => !ours.has(id));
        expect(await search.select(p.ask, read), p.key).toEqual(sent);
      }
    } finally {
      await search.close();
    }
  });
});
