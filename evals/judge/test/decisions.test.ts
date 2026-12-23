// The decisions of a run on the frozen rows, a lost answer included: the cases named when the rules
// were settled (2026-12-22, before any model call), and the text that states them.
import { describe, expect, it } from 'vitest';
import { loadPlan } from '../lib/files.ts';
import { proportion } from '../lib/limits.ts';
import { buildReport, reportText } from '../lib/report.ts';
import { decisionsOf, openingOf, type Verdict } from '../lib/score.ts';
import { record } from './fixtures.ts';

const { frozen, b, planned } = await loadPlan();
const a = frozen.rows.filter((r) => r.set === 'A');
const ofShape = (shape: string) => a.filter((r) => r.kind === shape).map((r) => r.id);
const wrong = a.filter((r) => r.truth === 'wrong').map((r) => r.id);
const right = a.filter((r) => r.truth === 'right').map((r) => r.id);
const ordinary = b.filter((r) => r.part === 'unknown').map((r) => r.id);
const rules = (gold: boolean) =>
  b.filter((r) => r.part === 'rules_exact' && (r.gold === 'exact') === gold).map((r) => r.id);

/** Every row judged as it is, but for what `other` says of some; null is a lost answer. */
function said(other: Readonly<Record<string, Verdict>> = {}) {
  const of = (rows: readonly { id: string; right: boolean }[]) =>
    new Map(
      rows.map((r) => [r.id, r.id in other ? other[r.id] : r.right ? 'exact' : 'variant']),
    ) as ReadonlyMap<string, Verdict>;
  const setA = of(a.map((r) => ({ id: r.id, right: r.truth === 'right' })));
  const setB = of(b.map((r) => ({ id: r.id, right: r.gold === 'exact' })));
  return { batched: setA, alone: setA, b: setB };
}
const all = (ids: readonly string[], verdict: Verdict) =>
  Object.fromEntries(ids.map((id) => [id, verdict]));
const decide = (other: Readonly<Record<string, Verdict>> = {}) => decisionsOf(a, b, said(other));

describe('decision 1 by shape', () => {
  const retest = (...close: string[]) => ({ opening: 'close_shapes_and_retest', close });
  const notJudged = { opening: 'not_judged', close: [] };
  it.each([
    ['13 all in H1', { H1: 13 }, retest('H1')],
    ['12 in H1, as before', { H1: 12 }, retest('H1')],
    ['13 spread over six', { H1: 4, H2: 3, H3: 2, H4: 2, H5: 1, H6: 1 }, notJudged],
    ['20 in H1 and 3 in H6', { H1: 20, H6: 3 }, retest('H1')],
    ['20 in H1 and 4 left elsewhere', { H1: 20, H5: 1, H6: 3 }, notJudged],
    ['4 in H1, 4 in H2, 5 elsewhere', { H1: 4, H2: 4, H3: 3, H4: 2 }, notJudged],
    ['4 in H1, 4 in H2, 4 elsewhere', { H1: 4, H2: 4, H3: 3, H4: 1 }, retest('H1', 'H2')],
    ['13 with no shape at 4', { H1: 3, H2: 3, H3: 3, H4: 2, H5: 1, H6: 1 }, notJudged],
    ['every shape at 4: none is left', { H1: 4, H2: 4, H3: 4, H4: 4, H5: 4, H6: 4 }, notJudged],
  ])('%s', (_, shapes, outcome) => {
    expect(openingOf([shapes], 60)).toEqual(outcome);
  });

  it('is unchanged under 13', () => {
    const ships = (opening: string) => ({ opening, close: [] });
    expect(openingOf([{}], 30)).toEqual(ships('ships'));
    expect(openingOf([{ H1: 3 }], 30)).toEqual(ships('ships'));
    expect(openingOf([{ H1: 3 }], 29)).toEqual(ships('ships_no_gain_claimed'));
    expect(openingOf([{ H1: 4 }], 0)).toEqual(retest('H1'));
    expect(openingOf([{ H1: 3, H2: 1 }], 60)).toEqual(retest());
    expect(openingOf([{ H1: 4, H2: 4, H3: 4 }], 60)).toEqual(retest('H1', 'H2', 'H3'));
  });

  it('takes the worse reading for the total, for each shape and for what is left', () => {
    expect(openingOf([{ H1: 13 }, { H2: 4 }], 60)).toEqual(retest('H1', 'H2'));
    // H1 closes on the first reading; the second leaves four behind.
    expect(openingOf([{ H1: 13 }, { H2: 2, H3: 2 }], 60)).toEqual(notJudged);
  });
});

describe('a lost answer', () => {
  const [w1, w2, w3, w4] = ofShape('H2') as [string, string, string, string];

  it('changes nothing where there is none', () => {
    const d = decide(all([w1, w2, w3], 'exact'));
    expect(d.opening).toMatchObject({ decided: { opening: 'ships', close: [] }, unanswered: 0 });
    expect(d.ordinary).toMatchObject({ decided: true, unanswered: 0 });
    expect(d.rulesExact).toMatchObject({ decided: 'veto', unanswered: 0 });
  });

  it('beside 3 false accepts leaves decision 1 open: the fourth would close the shape', () => {
    const { opening } = decide({ ...all([w1, w2, w3], 'exact'), [w4]: null });
    expect(opening).toEqual({
      decided: null,
      outcomes: [
        { opening: 'ships', close: [] },
        { opening: 'close_shapes_and_retest', close: ['H2'] },
      ],
      exhaustive: true,
      unanswered: 1,
      unansweredWrong: 1,
      unansweredRight: 0,
      falseAccepts: [3, 4],
      recovered: [60, 60],
    });
  });

  it('counts though only one of the two readings lost it, and a row once', () => {
    const s = said(all([w1, w2, w3], 'exact'));
    const alone = new Map(s.alone).set(w4, null);
    expect(decisionsOf(a, b, { ...s, alone }).opening).toMatchObject({
      decided: null,
      unanswered: 1,
    });
    const both = decisionsOf(a, b, { ...s, alone, batched: alone });
    expect(both.opening).toMatchObject({ decided: null, unanswered: 1 });
  });

  it('counts when only the batched reading lost it', () => {
    const s = said(all([w1, w2, w3], 'exact'));
    const batched = new Map(s.batched).set(w4, null);
    const { opening } = decisionsOf(a, b, { ...s, batched });
    expect(opening).toMatchObject({ decided: null, unanswered: 1, unansweredWrong: 1 });
  });

  it('or none: the recovery is the lower of the two readings, whichever that is', () => {
    const fewer = said(all(right.slice(0, 31), 'variant')).batched;
    for (const s of [
      { ...said(), batched: fewer },
      { ...said(), alone: fewer },
    ]) {
      expect(decisionsOf(a, b, s).opening).toMatchObject({
        decided: { opening: 'ships_no_gain_claimed' },
        recovered: [29, 29],
      });
    }
  });

  it('that could only close another shape leaves it open too', () => {
    const accepted = all([...ofShape('H1').slice(0, 4), ...ofShape('H6').slice(0, 3)], 'exact');
    const lost = { [ofShape('H6')[3] as string]: null };
    expect(decide({ ...accepted, ...lost }).opening).toMatchObject({
      decided: null,
      outcomes: [{ close: ['H1'] }, { close: ['H1', 'H6'] }],
    });
  });

  it('in two shapes leaves open what the two ends agree on (the reviewer’s case)', () => {
    const counts = { H1: 4, H2: 4, H3: 3, H4: 1, H5: 1, H6: 1 };
    const accepted = Object.entries(counts).flatMap(([shape, n]) => ofShape(shape).slice(0, n));
    const lost = [ofShape('H3')[3], ofShape('H6')[1]] as [string, string];
    expect(decide({ ...all(accepted, 'exact'), ...all(lost, null) }).opening).toMatchObject({
      decided: null,
      outcomes: [
        { opening: 'not_judged', close: [] },
        { opening: 'close_shapes_and_retest', close: ['H1', 'H2', 'H3'] },
      ],
      unanswered: 2,
    });
    // Neither of the two ends says so.
    expect(decide(all(accepted, 'exact')).opening.decided?.opening).toBe('not_judged');
    expect(decide(all([...accepted, ...lost], 'exact')).opening.decided?.opening).toBe(
      'not_judged',
    );
  });

  it('of a right row only lowers the recovery, unless that crosses 30', () => {
    const lost = (n: number, k: number) =>
      decide({ ...all(right.slice(0, n), null), ...all(right.slice(n, n + k), 'variant') }).opening;
    expect(lost(20, 0)).toMatchObject({ decided: { opening: 'ships' }, recovered: [40, 60] });
    expect(lost(1, 29)).toMatchObject({ decided: { opening: 'ships' }, recovered: [30, 31] });
    expect(lost(1, 30)).toMatchObject({
      ...{ decided: null, recovered: [29, 30], unansweredRight: 1, unansweredWrong: 0 },
      outcomes: [{ opening: 'ships_no_gain_claimed' }, { opening: 'ships' }],
    });
    expect(lost(1, 31)).toMatchObject({ decided: { opening: 'ships_no_gain_claimed' } });
  });

  it('beside 2 of 89 ordinary rows judged exact leaves decision 2 open', () => {
    const two = all(ordinary.slice(0, 2), 'exact');
    expect(decide(two).ordinary.decided).toBe(true);
    expect(decide({ ...two, [ordinary[2] as string]: null }).ordinary).toEqual({
      ...{ decided: null, outcomes: [true, false], exhaustive: true, unanswered: 1 },
      judgedExact: [2, 3],
    });
    expect(decide({ [ordinary[2] as string]: null }).ordinary.decided).toBe(true);
    expect(decide(all(ordinary.slice(0, 3), 'exact')).ordinary.decided).toBe(false);
  });

  it('is taken as removed and as kept in both readings of decision 3', () => {
    const [off, good] = [rules(false), rules(true)];
    // 14 of the 21 wrong rows removed for certain and one more unanswered.
    const open = decide({ ...all(off.slice(0, 6), 'exact'), [off[6] as string]: null });
    expect(open.rulesExact).toMatchObject({ decided: null, unanswered: 1 });
    // As `unknown` it would be removed under confirm alone.
    expect([...open.rulesExact.outcomes].sort()).toEqual([
      'confirm',
      'too_few_wrong_removed',
      'veto',
    ]);
    // 5 of the 61 right rows lost for certain and one more unanswered.
    const lost = decide({ ...all(good.slice(0, 5), 'variant'), [good[5] as string]: null });
    expect(lost.rulesExact.decided).toBeNull();
    expect([...lost.rulesExact.outcomes].sort()).toEqual(['too_many_right_lost', 'veto']);
    // Confirm alone passes (`unknown` removes there and not under veto), and one row may undo it.
    const confirm = all(off.slice(0, 7), 'unknown');
    expect(decide(confirm).rulesExact.decided).toBe('confirm');
    expect(decide({ ...confirm, ...all(good.slice(0, 5), 'unknown') }).rulesExact.decided).toBe(
      'confirm',
    );
    expect(
      decide({ ...confirm, ...all(good.slice(0, 5), 'unknown'), [good[5] as string]: null })
        .rulesExact,
    ).toMatchObject({ decided: null, outcomes: expect.arrayContaining(['confirm']) });
  });

  it('of a wrong and a right row leaves decision 3 open where its ends agree (the reviewer’s case)', () => {
    const [off, good] = [rules(false), rules(true)];
    const at = (from: readonly string[], i: number, verdict: Verdict) => ({
      [from[i] as string]: verdict,
    });
    // 14 wrong rows removed, one `unknown`, one lost, the rest kept.
    const wrongs = {
      ...at(off, 0, 'unknown'),
      ...at(off, 1, null),
      ...all(off.slice(2, 7), 'exact'),
    };
    const rights = {
      ...all(good.slice(0, 5), 'variant'),
      ...at(good, 5, 'unknown'),
      ...at(good, 6, null),
    };
    const { rulesExact } = decide({ ...wrongs, ...rights });
    expect(rulesExact).toMatchObject({ decided: null, unanswered: 2 });
    expect(rulesExact.outcomes).toContain('veto');
    expect(rulesExact.outcomes).toContain('too_many_right_lost');
    const removed = { ...wrongs, ...rights, ...at(off, 1, 'variant') };
    expect(decide({ ...removed, ...at(good, 6, 'exact') }).rulesExact.decided).toBe('veto');
    const [none, every] = [
      { ...removed, ...at(good, 6, 'variant') },
      { ...wrongs, ...rights, ...at(off, 1, 'exact'), ...at(good, 6, 'exact') },
    ];
    expect(decide(none).rulesExact.decided).toBe('too_many_right_lost');
    expect(decide(every).rulesExact.decided).toBe('too_many_right_lost');
  });
});

describe('the report of the frozen rows', () => {
  const report = (other: Readonly<Record<string, Verdict>>) => {
    const s = said(other);
    const live = new Map(
      frozen.rows.filter((r) => r.set === 'live').map((r) => [r.id, 'exact'] as const),
    );
    const of = { A: s.batched, alone: s.alone, B: s.b, live, no_must_haves: new Map() };
    const records = planned.map((p) => {
      const ids = p.rows.map((r) => r.id);
      const verdicts = Object.fromEntries(
        ids.flatMap((id) => {
          const v = of[p.part].get(id) ?? null;
          return v === null ? [] : [[id, v]];
        }),
      );
      const n = Object.keys(verdicts).length;
      const status = n === 0 ? 'failed' : n < ids.length ? 'partial' : 'answered';
      return record({ key: p.key, part: p.part, trial: p.trial, rows: ids, verdicts, status });
    });
    return reportText(buildReport(frozen, b, planned, records));
  };

  it('decides nothing when all 561 batches failed', () => {
    expect(planned).toHaveLength(561);
    const failed = planned.map((p) =>
      record({
        ...{ key: p.key, part: p.part, trial: p.trial, rows: p.rows.map((r) => r.id) },
        ...{ status: 'failed', verdicts: {} },
      }),
    );
    const r = buildReport(frozen, b, planned, failed);
    const d = r.figures?.decisions;
    expect([d?.opening.decided, d?.ordinary.decided, d?.rulesExact.decided]).toEqual([
      null,
      null,
      null,
    ]);
    expect(d?.opening).toMatchObject({ unansweredWrong: 120, unansweredRight: 60 });
    const text = reportText(r);
    expect(text.match(/: not decided, /g)).toHaveLength(3);
    expect(text).toContain('in either reading, and 240 answers are missing.');
    expect(text).toContain('1. opening: not decided, 120 wrong and 60 right rows have no answer');
    expect(text).toContain('2. ordinary unknown rows: not decided, 89 rows have no answer');
    expect(text).toContain('3. rules-only exact rows: not decided, 82 rows have no answer');
    expect(text).toContain('62 different sets of shapes');
    expect(text).toContain('taken by sets of shapes and not row by row');
    expect(text).toContain('Not final: 561 batches got no reply from the model');
  });

  it('leads with the shapes and says so when one holds every false accept', () => {
    const text = report(all(ofShape('H6').slice(0, 3), 'exact'));
    const at = (part: string) => {
      expect(text).toContain(part);
      return text.indexOf(part);
    };
    expect(at('Wrong rows judged exact, by shape')).toBeLessThan(at('Decisions'));
    expect(at('Decisions')).toBeLessThan(at('Set A, in batches'));
    expect(text).toMatch(/ {2}H6 .*batched 3\/20 .*alone 3\/20 /);
    expect(text).toContain('Every false accept sits in one shape: H6.');
    expect(
      report({ [wrong[0] as string]: 'exact', [wrong[119] as string]: 'exact' }),
    ).not.toContain('sits in one shape');
  });

  it('names every outcome that lost answers leave open', () => {
    const counts = { H1: 4, H2: 4, H3: 3, H4: 1, H5: 1, H6: 1 };
    const accepted = Object.entries(counts).flatMap(([shape, n]) => ofShape(shape).slice(0, n));
    const lost = [ofShape('H3')[3], ofShape('H6')[1]] as [string, string];
    const text = report({ ...all(accepted, 'exact'), ...all(lost, null) });
    expect(text).toContain(
      '1. opening: not decided, 2 wrong and 0 right rows have no answer; depending on them it is "opened rows are not judged" or "close H1, H2, H3 for the judge',
    );
    const three = all([...ofShape('H1').slice(0, 3), ...ofShape('H2').slice(0, 3)], 'exact');
    const each = all([ofShape('H1')[3] as string, ofShape('H2')[3] as string], null);
    expect(report({ ...three, ...each })).toContain(
      'close one of these sets of shapes for the judge: none, H1, H2, H1+H2; the rest ships only if',
    );
  });

  it('states beside "ships" what it rests on', () => {
    const text = report({});
    const [, after] = text.split('  1. opening: ships');
    const beside = after?.split('  2. ordinary')[0] ?? '';
    for (const part of [
      'H1 is one brand (Western Digital)',
      '106 of the 120 wrong rows have authored titles',
      'without an answer: 0 wrong, 0 right',
      '120 wrong rows come from 62 asked names',
      'narrower than the truth',
      "The reviewer's reading, not a measurement: about 101 of the 120",
    ]) {
      expect(beside).toContain(part);
    }
    const third = text.split('  3. rules-only')[1];
    expect(third).toContain('21 wrong rows come from 9 products');
    expect(third).toContain('permission to build and not proof of the gate');
    expect(third).toContain('0.807');
    expect(proportion(64, 71).low).toBeCloseTo(0.807, 3);
  });

  it('gives the rows that are not decidable by shape, H5 apart with its reason', () => {
    const text = report({});
    expect(text).toContain('not decidable from the listing: H2 5, H4 1, H5 20, H6 14');
    expect(text).toMatch(/H5 .*did not show the asked name.*judge is sent it.*: 0\/20 /);
    expect(text).toMatch(/not decidable, the other shapes: 0\/20 /);
  });
});

it('a report names the prompt its records were made under, whole or not', () => {
  const all = planned.map((p) =>
    record({
      ...{ key: p.key, part: p.part, trial: p.trial, rows: p.rows.map((r) => r.id) },
      promptVersions: ['search-judge-2'],
    }),
  );
  const second = (records: typeof all) =>
    reportText(buildReport(frozen, b, planned, records)).split('\n')[1];
  expect(second(all)).toBe('Judge prompt: search-judge-2');
  expect(second(all.slice(0, 1))).toBe('Judge prompt: search-judge-2');
  expect(second([])).toBe('Judge prompt: none recorded');
});
