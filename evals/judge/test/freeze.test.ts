import { describe, expect, it } from 'vitest';
import { planFor } from '../lib/files.ts';
import { type Frozen, freeze, openFrozen, sha256, textOf } from '../lib/freeze.ts';
import { projectedNanos } from '../lib/plan.ts';
import { Candidates, SHAPES } from '../lib/rows.ts';
import { B, CANDIDATES, labeller, three } from './fixtures.ts';

const of = (f: Frozen, truth: 'right' | 'wrong') => f.rows.filter((r) => r.truth === truth);
const PLAN = await planFor(freeze(CANDIDATES, three()), B);
const byKind = (f: Frozen, kind: string) => f.rows.filter((r) => r.kind === kind).length;

describe('freezing', () => {
  const frozen = freeze(CANDIDATES, three());

  it('takes 20 of each shape, 60 right rows and the live pairs', () => {
    expect(frozen.wrongByShape).toEqual(Object.fromEntries(SHAPES.map((s) => [s, 20])));
    expect(of(frozen, 'right')).toHaveLength(60);
    expect(byKind(frozen, 'dev')).toBe(5);
    expect(byKind(frozen, 'twin')).toBeLessThanOrEqual(30);
    expect(frozen.rows.filter((r) => r.set === 'live')).toHaveLength(2);
  });

  it('takes at most three wrong rows of one asked name, over all shapes', () => {
    const n = new Map<string, number>();
    for (const r of of(frozen, 'wrong')) n.set(r.ask.name, (n.get(r.ask.name) ?? 0) + 1);
    expect(Math.max(...n.values())).toBeLessThanOrEqual(3);
    expect(n.size).toBeGreaterThanOrEqual(40);
  });

  it('counts one asked name over different asks', () => {
    // Seven of the 24 rows of H6 under one name: 17 and three of them are just the quota.
    let renamed = 0;
    const some = Candidates.parse({
      ...CANDIDATES,
      rows: CANDIDATES.rows.map((r) =>
        r.kind === 'H6' && ++renamed <= 7 ? { ...r, ask: { ...r.ask, name: 'One name' } } : r,
      ),
    });
    const next = freeze(some, three(undefined, 1, some));
    expect(next.wrongByShape.H6).toBe(20);
    expect(of(next, 'wrong').filter((r) => r.ask.name === 'One name')).toHaveLength(3);
  });

  it('does not depend on the order of the label files', () => {
    const again = freeze(
      CANDIDATES,
      three().map((f) => ({ ...f, labels: [...f.labels].reverse() })),
    );
    expect(textOf(again)).toBe(textOf(frozen));
  });

  it.each([1, 2, 3])('drops a row labeller %i alone sees otherwise, and takes another', (nth) => {
    const gone = of(frozen, 'wrong').filter((r) => r.kind === 'H1')[0]?.id;
    const next = freeze(
      CANDIDATES,
      three((r) => (r.id === gone ? { relation: 'exact' } : undefined), nth),
    );
    expect(next.rows.map((r) => r.id)).not.toContain(gone);
    expect(next.wrongByShape.H1).toBe(20);
    expect(next.thinned.H1).toEqual({ offered: 24, stood: 23 });
  });

  it.each([1, 2, 3])('counts an unknown as not exact, and a right row needs three (%i)', (nth) => {
    const next = freeze(
      CANDIDATES,
      three((r) => (r.kind === 'dev' || r.kind === 'H2' ? { relation: 'unknown' } : {}), nth),
    );
    expect(next.thinned.dev).toEqual({ offered: 5, stood: 0 });
    expect(next.thinned.H2).toEqual({ offered: 24, stood: 24 });
  });

  it('fills a short shape from H4, then H6, and says so', () => {
    let kept = 0;
    const next = freeze(
      CANDIDATES,
      three((r) => (r.kind === 'H5' && ++kept > 17 ? { relation: 'exact' as const } : undefined)),
    );
    expect(next.wrongByShape.H5).toBe(17);
    expect(next.wrongByShape.H4).toBeGreaterThan(20);
    expect(of(next, 'wrong')).toHaveLength(120);
  });

  it.each([1, 2, 3])('is decidable only when all three say so (%i does not)', (nth) => {
    const id = of(frozen, 'wrong')[0]?.id;
    const next = freeze(
      CANDIDATES,
      three((r) => (r.id === id ? { decidable: 'no' } : undefined), nth),
    );
    expect(next.rows.filter((r) => !r.decidable).map((r) => r.id)).toEqual([id]);
  });

  it('keeps the three labels of a row, in the order of the labellers', () => {
    const id = of(frozen, 'wrong')[0]?.id;
    const next = freeze(
      CANDIDATES,
      three((r) => (r.id === id ? { relation: 'variant' } : undefined), 3),
    );
    expect(next.labellers.map((l) => l.labellerId)).toEqual(['l1', 'l2', 'l3']);
    const { labels } = next.rows.find((r) => r.id === id) ?? {};
    expect(labels).toEqual(['other_model', 'other_model', 'variant']);
  });

  it('refuses labels that are not whole, another number of them, and one labeller twice', () => {
    const [l1, l2] = [labeller('l1'), labeller('l2')];
    const l3 = labeller('l3');
    const cut = { ...l3, labels: l3.labels.slice(1) };
    expect(() => freeze(CANDIDATES, [l1, l2, cut])).toThrow('1 items without a label');
    const twice = { ...l3, labels: [...l3.labels, ...l3.labels.slice(0, 1)] };
    expect(() => freeze(CANDIDATES, [l1, l2, twice])).toThrow('an item twice');
    expect(() => freeze(CANDIDATES, [l1, l2, l1])).toThrow('one labeller twice');
    expect(() => freeze(CANDIDATES, [l1, l2])).toThrow('2 label files');
    expect(() => freeze(CANDIDATES, [...three(), labeller('l4')])).toThrow('4 label files');
  });

  it('refuses to freeze fewer rows than were fixed', () => {
    const few = Candidates.parse({
      ...CANDIDATES,
      rows: CANDIDATES.rows.filter((r) => !['H1', 'H2'].includes(r.kind)),
    });
    expect(() => freeze(few, three(undefined, 1, few))).toThrow('are needed');
  });

  it('opens only the bytes that were frozen', () => {
    const text = textOf(frozen);
    expect(openFrozen(text, `${sha256(text)}\n`)).toEqual(frozen);
    expect(() => openFrozen(text.replace('WD Red', 'WD Rod'), sha256(text))).toThrow(
      'not the ones',
    );
  });

  describe('the plan', () => {
    const plan = PLAN;
    const some = (part: string, trial: number) =>
      plan.filter((p) => p.part === part && p.trial === trial);

    it('judges set A in batches three times and alone once, set B three times', () => {
      const rows = (part: string, trial: number) => some(part, trial).flatMap((p) => p.rows);
      for (const trial of [1, 2, 3]) {
        expect(rows('A', trial)).toHaveLength(180);
        expect(rows('B', trial)).toHaveLength(175);
        expect(some('B', trial)).toHaveLength(39);
      }
      expect(some('alone', 1)).toHaveLength(180);
      expect(some('alone', 2)).toHaveLength(0);
      expect(new Set(plan.map((p) => p.key)).size).toBe(plan.length);
    });

    it('sends no batch over fifteen, and everything of trial 1 before a repeat', () => {
      expect(Math.max(...plan.map((p) => p.rows.length))).toBe(15);
      const trials = plan.map((p) => p.trial);
      expect(trials).toEqual([...trials].sort());
    });

    it('repeats a trial in the same order', () => {
      const ids = (trial: number) => some('A', trial).map((p) => p.rows.map((r) => r.id));
      expect(ids(2)).toEqual(ids(1));
    });

    it('is projected by the size of a batch, as the recorded run measured it', () => {
      expect([1, 2, 5, 6, 10, 11, 15].map(projectedNanos)).toEqual([
        300_000, 478_000, 761_000, 1_023_000, 1_023_000, 1_364_000, 1_364_000,
      ]);
    });

    it('is projected far under the cap', () => {
      const nanos = plan.reduce((s, p) => s + projectedNanos(p.rows.length), 0);
      expect(nanos).toBeLessThan(300_000_000);
    });
  });
});
