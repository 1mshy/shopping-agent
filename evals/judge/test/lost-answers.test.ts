// Every way the lost answers could have fallen, against what the scorer says of them. The full
// enumeration here goes row by row and is written apart from the scorer's own, on purpose.
import { describe, expect, it } from 'vitest';
import { seededRandom } from '../../gold/lib/seeded.ts';
import { SHAPES, type Shape } from '../lib/rows.ts';
import {
  type ByShape,
  openingOf,
  openingOutcomes,
  type RulesCounts,
  rulesExactOf,
  rulesExactOutcomes,
} from '../lib/score.ts';

type Counts = readonly number[];
const by = (c: Counts): ByShape => Object.fromEntries(SHAPES.map((s, i) => [s, c[i] ?? 0]));
const zero: Counts = SHAPES.map(() => 0);
const keys = (outcomes: readonly unknown[]) => outcomes.map((o) => JSON.stringify(o)).sort();
/** A lost wrong row: the reading that lost it and its shape. */
type Hole = readonly [reading: number, shape: number];

/** Decision 1 for every subset of the lost rows accepted. */
function fullOpening(accepted: readonly Counts[], holes: readonly Hole[]): string[] {
  const found = new Set<string>();
  for (let bits = 0; bits < 2 ** holes.length; bits += 1) {
    const counts = accepted.map((c) => [...c]);
    holes.forEach(([reading, shape], i) => {
      const row = counts[reading];
      if (row !== undefined && (bits >> i) % 2 === 1) row[shape] = (row[shape] ?? 0) + 1;
    });
    found.add(JSON.stringify(openingOf(counts.map(by), 60)));
  }
  return [...found].sort();
}
const lostOf = (holes: readonly Hole[], reading: number) =>
  by(zero.map((_, shape) => holes.filter(([r, s]) => r === reading && s === shape).length));
const ours = (accepted: readonly Counts[], holes: readonly Hole[], most?: number) =>
  openingOutcomes(
    accepted.map((c, i) => ({ accepted: by(c), lost: lostOf(holes, i) })),
    [60, 60],
    most,
  );

/** All vectors of 0 to `max` a shape, largest first: the order of the shapes plays no part. */
function sorted(max: number, length: number = SHAPES.length): number[][] {
  if (length === 0) return [[]];
  return sorted(max, length - 1).flatMap((v) =>
    Array.from({ length: (v.at(-1) ?? max) + 1 }, (_, n) => [...v, n]),
  );
}
/** `n` lost rows of one reading, in every choice of shapes. */
function choices(n: number, from = 0): Hole[][] {
  if (n === 0) return [[]];
  return SHAPES.flatMap((_, shape) =>
    shape < from ? [] : choices(n - 1, shape).map((rest): Hole[] => [[0, shape], ...rest]),
  );
}

/**
 * The work: every state of up to five accepted rows a shape, times every choice of the lost ones, each
 * decided three ways (and 6,000 random states, the same). A second or so a test on a quiet machine;
 * 8.7 s was seen on a starved one, past vitest's own 5 s.
 */
const LIMIT = { timeout: 120_000 };

describe('decision 1, every way the lost answers could fall', LIMIT, () => {
  it.each([
    [1, 0, 0],
    [2, 51, 32],
    [3, 405, 162],
  ])(
    '%i lost: no state is decided that a completion contradicts (the two ends had %i; sets of shapes alone leave %i without an outcome)',
    (n, old, unnamed) => {
      const seen = { states: 0, ends: 0, shapes: 0, rows: 0, unnamed: 0 };
      for (const low of sorted(5)) {
        for (const holes of choices(n)) {
          // The reviewer's states: at most two lost rows a shape.
          if (n === 3 && new Set(holes.map(([, s]) => s)).size === 1) continue;
          seen.states += 1;
          const full = fullOpening([low], holes);
          const high = low.map((k, i) => k + holes.filter(([, s]) => s === i).length);
          const ends = new Set([low, high].map((c) => JSON.stringify(openingOf([by(c)], 60))));
          if (ends.size === 1 && full.length > 1) seen.ends += 1;
          // By sets of shapes alone, as for a run that lost too much to try row by row.
          const shapes = ours([low], holes, 0);
          expect(shapes.exhaustive).toBe(false);
          if ((shapes.outcomes.length === 1) !== (full.length === 1)) seen.shapes += 1;
          // Row by row, as the scorer does it here: the very same outcomes.
          const rows = ours([low], holes);
          expect(rows.exhaustive).toBe(true);
          if (JSON.stringify(keys(rows.outcomes)) !== JSON.stringify(full)) seen.rows += 1;
          if (shapes.outcomes.length < full.length) seen.unnamed += 1;
        }
      }
      expect(seen.states).toBeGreaterThan(2_000);
      expect(seen).toMatchObject({ ends: old, unnamed, shapes: 0, rows: 0 });
    },
  );

  it.each([2, 3])('%i lost over both readings: none either', (n) => {
    const random = seededRandom(`lost/${n}`);
    const pick = (below: number) => Math.floor(random() * below);
    const seen = { states: 0, open: 0, shapes: 0, rows: 0 };
    for (let i = 0; i < 6_000; i += 1) {
      const accepted = [0, 1].map(() => zero.map(() => pick(6)));
      const holes = Array.from({ length: n }, (): Hole => [pick(2), pick(6)]);
      const full = fullOpening(accepted, holes);
      seen.states += 1;
      if (full.length > 1) seen.open += 1;
      if ((ours(accepted, holes, 0).outcomes.length === 1) !== (full.length === 1))
        seen.shapes += 1;
      if (JSON.stringify(keys(ours(accepted, holes).outcomes)) !== JSON.stringify(full))
        seen.rows += 1;
    }
    expect(seen.open).toBeGreaterThan(300);
    expect(seen).toMatchObject({ shapes: 0, rows: 0 });
  });

  it('names an outcome that lies between two of the sets of shapes', () => {
    // H2 closes with both lost rows and not with one: only that one leaves four behind.
    const low: Counts = [9, 2, 1, 0, 0, 0];
    const holes: Hole[] = [
      [0, 1],
      [0, 1],
    ];
    const names = (most?: number) => ours([low], holes, most).outcomes.map((o) => o.opening);
    expect(names(0)).not.toContain('not_judged');
    expect(names()).toContain('not_judged');
  });

  it('takes the recovery at both its ends', () => {
    const none = [{ accepted: by(zero), lost: by([1]) }];
    expect(
      openingOutcomes(none, [29, 30])
        .outcomes.map((o) => o.opening)
        .sort(),
    ).toEqual(['ships', 'ships_no_gain_claimed']);
  });
});

describe('decision 3, every way the lost answers could fall', () => {
  /** Each lost row as another relation (removed), `unknown` (removed under confirm only) or `exact`. */
  function full(c: RulesCounts): string[] {
    const found = new Set<string>();
    const n = c.wrong.lost + c.right.lost;
    for (let way = 0; way < 3 ** n; way += 1) {
      const add = { wrong: [0, 0, 0], right: [0, 0, 0] };
      for (let i = 0; i < n; i += 1) {
        const fell = Math.floor(way / 3 ** i) % 3;
        const row = i < c.wrong.lost ? add.wrong : add.right;
        row[fell] = (row[fell] ?? 0) + 1;
      }
      const of = (side: 'wrong' | 'right', confirm: boolean) =>
        c[side].removed +
        (add[side][0] ?? 0) +
        (confirm ? c[side].unknown + (add[side][1] ?? 0) : 0);
      const reading = (confirm: boolean) => ({
        removed: { k: of('wrong', confirm) },
        lost: { k: of('right', confirm) },
      });
      found.add(rulesExactOf({ veto: reading(false), confirm: reading(true) }));
    }
    return [...found].sort();
  }
  const range = (from: number, to: number) =>
    Array.from({ length: to - from + 1 }, (_, i) => from + i);

  it('decides none that a completion contradicts (the two ends had 64) and names every outcome', () => {
    const seen = { states: 0, agree: 0, ends: 0, wrong: 0, unnamed: 0 };
    for (const removed of range(11, 17))
      for (const unknownWrong of range(0, 3))
        for (const lostWrong of range(0, 2))
          for (const gone of range(3, 7))
            for (const unknownRight of range(0, 3))
              for (const lostRight of range(0, 2)) {
                if (lostWrong + lostRight === 0 || removed + unknownWrong + lostWrong > 21)
                  continue;
                const c: RulesCounts = {
                  wrong: { removed, unknown: unknownWrong, lost: lostWrong },
                  right: { removed: gone, unknown: unknownRight, lost: lostRight },
                };
                seen.states += 1;
                const every = full(c);
                const end = (w: number, r: number) =>
                  full({
                    wrong: { removed: removed + w, unknown: unknownWrong, lost: 0 },
                    right: { removed: gone + r, unknown: unknownRight, lost: 0 },
                  })[0];
                if (end(lostWrong, lostRight) === end(0, 0)) {
                  seen.agree += 1;
                  if (every.length > 1) seen.ends += 1;
                }
                const found = [...rulesExactOutcomes(c)].sort();
                if ((found.length === 1) !== (every.length === 1)) seen.wrong += 1;
                if (JSON.stringify(found) !== JSON.stringify(every)) seen.unnamed += 1;
              }
    expect(seen).toMatchObject({ agree: 3_036, ends: 64, wrong: 0, unnamed: 0 });
  });

  it('can be taken for a run that lost every answer', () => {
    const lost = (n: number) => ({ removed: 0, unknown: 0, lost: n });
    expect([...rulesExactOutcomes({ wrong: lost(21), right: lost(61) })].sort()).toEqual([
      'confirm',
      'too_few_wrong_removed',
      'too_many_right_lost',
      'veto',
    ]);
  });
});

it('a shape that lost every row in both readings is tried by sets of shapes, and says so', () => {
  const lost = by(SHAPES.map(() => 20));
  const readings = [0, 1].map(() => ({ accepted: by(zero), lost }));
  const { outcomes, exhaustive } = openingOutcomes(readings, [0, 60]);
  expect(exhaustive).toBe(false);
  expect(new Set(outcomes.map((o) => o.opening))).toEqual(
    new Set(['ships', 'ships_no_gain_claimed', 'close_shapes_and_retest', 'not_judged']),
  );
  const closes = (shape: Shape) => outcomes.some((o) => o.close.join() === shape);
  expect(SHAPES.every(closes)).toBe(true);
});
