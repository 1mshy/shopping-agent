import { describe, expect, it } from 'vitest';
import type { BRow } from '../lib/candidates.ts';
import { planFor } from '../lib/files.ts';
import { type FrozenRow, freeze } from '../lib/freeze.ts';
import { proportion } from '../lib/limits.ts';
import { buildReport, reportText } from '../lib/report.ts';
import {
  type BReading,
  rulesExactOf,
  scoreA,
  scoreB,
  stabilityOf,
  type Verdict,
  verdictsOf,
} from '../lib/score.ts';
import type { BatchRecord } from '../lib/step.ts';
import { B, CANDIDATES, record, three } from './fixtures.ts';

const ask = { name: 'x', brand: null, model: null, mustHave: [] };
const listing = { title: 't', brand: null, mpn: null, gtin: null, variant: {} };
const a = (id: string, kind: FrozenRow['kind'], askId: string, decidable = true): FrozenRow => ({
  id,
  sheetId: 'p001',
  set: 'A',
  truth: kind.startsWith('H') ? 'wrong' : 'right',
  kind,
  askId,
  ask,
  listing,
  facts: {},
  source: 'test',
  labels: ['exact', 'exact', 'exact'],
  decidable,
});
const map = (o: Record<string, Verdict>) => new Map(Object.entries(o));

describe('set A, counted by hand', () => {
  // Six wrong rows of three asked products, three right rows of two.
  const rows = [
    a('w1', 'H1', 'p'),
    a('w2', 'H1', 'p'),
    a('w3', 'H1', 'q'),
    a('w4', 'H6', 'q', false),
    a('w5', 'H6', 'r', false),
    a('w6', 'H6', 'r'),
    a('r1', 'dev', 'p'),
    a('r2', 'twin', 'q'),
    a('r3', 'twin', 'q'),
  ];
  const s = scoreA(
    rows,
    map({
      w1: 'exact',
      w2: 'exact',
      w3: 'other_line',
      w4: 'exact',
      w5: 'unknown',
      w6: null,
      r1: 'exact',
      r2: 'variant',
      r3: null,
    }),
  );

  it('counts false accepts, by shape, by what the listing settles and by asked product', () => {
    expect(s.wrong).toMatchObject({ k: 3, n: 6, unknown: 1, unanswered: 1, asks: 3 });
    expect(s.wrong.asksAccepted).toBe(2);
    expect(s.wrongByShape.H1).toMatchObject({ k: 2, n: 3 });
    expect(s.wrongByShape.H6).toMatchObject({ k: 1, n: 3 });
    expect(s.wrongDecidable).toMatchObject({ k: 2, n: 4 });
    expect(s.wrongUndecidable).toMatchObject({ k: 1, n: 2 });
  });

  it('counts recovered rows; no answer recovers nothing', () => {
    expect(s.right).toMatchObject({ k: 1, n: 3, unanswered: 1 });
    expect(s.rightByKind.twin).toMatchObject({ k: 0, n: 2 });
  });

  it('refuses a row that was not sent', () => {
    expect(() => scoreA(rows, map({ w1: 'exact' }))).toThrow('was not sent');
  });
});

describe('set B, counted by hand', () => {
  const b = (id: string, part: BRow['part'], gold: BRow['gold']): BRow => ({
    id,
    askId: id,
    ask,
    listing,
    gold,
    part,
  });
  const rows = [
    b('r1', 'rules_exact', 'exact'),
    b('r2', 'rules_exact', 'exact'),
    b('r3', 'rules_exact', 'exact'),
    b('w1', 'rules_exact', 'variant'),
    b('w2', 'rules_exact', 'unknown'),
    b('w3', 'rules_exact', 'other_model'),
    b('u1', 'unknown', 'other_line'),
    b('u2', 'unknown', 'other_line'),
    b('o1', 'opened', 'exact'),
  ];
  const s = scoreB(
    rows,
    map({
      r1: 'exact',
      r2: 'unknown',
      r3: 'variant',
      w1: 'exact',
      w2: null,
      w3: 'other_model',
      u1: 'exact',
      u2: 'unknown',
      o1: 'exact',
    }),
  );

  it('confirm keeps only the rows judged exact', () => {
    expect(s.confirm.removed).toMatchObject({ k: 2, n: 3 });
    expect(s.confirm.lost).toMatchObject({ k: 2, n: 3 });
    // 8 right and 1 wrong by identifier, and one of each kept.
    expect(s.confirm.precision).toMatchObject({ k: 9, n: 11 });
    expect(s.confirm.recall).toMatchObject({ k: 9, n: 77 });
  });

  it('veto takes away only what is judged another thing', () => {
    expect(s.veto.removed).toMatchObject({ k: 1, n: 3 });
    expect(s.veto.lost).toMatchObject({ k: 1, n: 3 });
    expect(s.veto.precision).toMatchObject({ k: 10, n: 13 });
  });

  it('counts the ordinary unknown rows apart from the opened ones', () => {
    expect(s.ordinary).toMatchObject({ k: 1, n: 2 });
    expect(s.unanswered).toBe(1);
  });
});

describe('the decisions', () => {
  const reading = (removed: number, lost: number): BReading => ({
    removed: proportion(removed, 21),
    lost: proportion(lost, 61),
    precision: proportion(0, 0),
    recall: proportion(0, 0),
  });
  it.each([
    [reading(15, 5), reading(21, 0), 'veto'],
    [reading(14, 0), reading(15, 5), 'confirm'],
    [reading(14, 0), reading(21, 6), 'too_many_right_lost'],
    [reading(14, 0), reading(14, 0), 'too_few_wrong_removed'],
  ])('rules-only exact rows (case %#)', (veto, confirm, expected) => {
    expect(rulesExactOf({ veto, confirm })).toBe(expected);
  });

  it('the worst corner of the rule is the 64 of 71 the note gives', () => {
    const rows = B.filter((r) => r.part === 'rules_exact');
    const [right, wrong] = [
      rows.filter((r) => r.gold === 'exact'),
      rows.filter((r) => r.gold !== 'exact'),
    ];
    const said = new Map<string, Verdict>([
      ...right.map((r, i) => [r.id, i < 5 ? 'variant' : 'exact'] as const),
      ...wrong.map((r, i) => [r.id, i < 15 ? 'variant' : 'exact'] as const),
    ]);
    const { veto } = scoreB(rows, said);
    expect(veto.precision).toMatchObject({ k: 64, n: 71 });
    expect(veto.recall).toMatchObject({ k: 64, n: 77 });
  });
});

describe('trials', () => {
  it('say which rows changed and which wrong rows were ever accepted', () => {
    const rows = [
      { id: 'a', wrong: true },
      { id: 'b', wrong: true },
      { id: 'c', wrong: false },
    ];
    const s = stabilityOf(rows, [
      map({ a: 'exact', b: 'unknown', c: 'exact' }),
      map({ a: 'variant', b: 'other_line', c: 'exact' }),
    ]);
    expect(s).toEqual({ rows: 3, changed: 1, wrongEver: 1 });
  });

  it('refuse a row judged twice in one trial', () => {
    const r = record({ key: 'A/x#1', rows: ['a'] });
    expect(() => verdictsOf([r, { ...r, key: 'A/y#1' }], 'A', 1)).toThrow('judged twice');
  });
});

const frozen = freeze(
  CANDIDATES,
  three().map((f, i) => ({ ...f, model: i < 2 ? 'model-a' : 'model-b' })),
);
const planned = await planFor(frozen, B);
describe('the report', () => {
  const truth = new Map<string, boolean>([
    ...frozen.rows.map((r) => [r.id, r.truth === 'right'] as const),
    ...B.map((r) => [r.id, r.gold === 'exact'] as const),
  ]);
  const records = planned.map(
    (p): BatchRecord =>
      record({
        key: p.key,
        part: p.part,
        trial: p.trial,
        rows: p.rows.map((r) => r.id),
        verdicts: Object.fromEntries(
          p.rows.map((r) => [r.id, truth.get(r.id) ? 'exact' : 'other_model']),
        ),
        calls: [{ usage: { 'gen_ai.usage.input_tokens': 10, 'gen_ai.usage.output_tokens': 2 } }],
      }),
  );

  it('of a judge that is always right ships, keeps and vetoes', () => {
    const r = buildReport(frozen, B, planned, records);
    expect(r.figures?.decisions).toMatchObject({
      opening: {
        decided: { opening: 'ships', close: [] },
        falseAccepts: [0, 0],
        recovered: [60, 60],
      },
      ordinary: { decided: true },
      rulesExact: { decided: 'veto' },
    });
    expect(r.figures?.b.veto.precision).toMatchObject({ k: 69, n: 70 });
    expect(r.stability?.a).toEqual({ rows: 180, changed: 0, wrongEver: 0 });
    expect(r.spend).toMatchObject({ inputTokens: 10 * planned.length, unknownCosts: 0 });
    const text = reportText(r);
    expect(text).toContain('l1 (model-a), l2 (model-a), l3 (model-b); 2 models');
    expect(text).toContain('opened, not the product: 0/120 = 0.000 [0.000, 0.030]');
    expect(text).toContain('69/125');
    expect(r.replies.reduce((sum, l) => sum + l.batches, 0)).toBe(planned.length);
    expect(text).toMatch(
      / {2}15 rows: 6 batches; asked once more 0; no verdict at all 0; a call failed 0; truncated 0;/,
    );
  });

  it('reads the second attempt of a batch that got no reply, and counts both', () => {
    const [first, second, ...rest] = records as [BatchRecord, BatchRecord, ...BatchRecord[]];
    const lost = (r: BatchRecord): BatchRecord => ({
      ...r,
      ...{ status: 'failed', verdicts: {}, calls: [{ reply: null }], costNanos: 2_100_000 },
    });
    const once = buildReport(frozen, B, planned, [lost(first), lost(second), ...rest]);
    expect(once).toMatchObject({ failedBatches: 2, reasked: 0, mayAskAgain: 2 });
    expect(reportText(once)).toContain('Not final: 2 batches got no reply from the model');
    const both = [lost(first), lost(second), ...rest];
    const r = buildReport(frozen, B, planned, [
      ...both,
      { ...first, attempt: 2 },
      { ...lost(second), attempt: 2 },
    ]);
    expect(r).toMatchObject({ failedBatches: 1, reasked: 2, mayAskAgain: 0 });
    expect(r.batches).toEqual({ planned: planned.length, recorded: planned.length });
    expect(r.spend.knownNanos).toBe((records.length - 1) * 400_000 + 3 * 2_100_000);
    const text = reportText(r);
    expect(text).toContain(
      '2 batches got no reply and were asked once more: 1 answered, 1 did not',
    );
    expect(text).not.toContain('Not final');
    expect(r.replies.reduce((n, l) => n + l.reasked, 0)).toBe(2);
  });

  it('reads no figure until trial 1 is whole, and no stability until all is', () => {
    const some = records.filter((r) => r.key !== planned[0]?.key);
    const early = buildReport(frozen, B, planned, some);
    expect(early.figures).toBeNull();
    expect(reportText(early)).toContain('no figure is read');
    expect(reportText(early)).toContain('Replies by batch size');
    const first = buildReport(
      frozen,
      B,
      planned,
      records.filter((r) => r.trial === 1),
    );
    expect(first.figures).not.toBeNull();
    expect(first.stability).toBeNull();
  });

  it('refuses records of other rows, and a batch twice', () => {
    const stray = record({ key: 'A/other#1', rows: ['z'] });
    expect(() => buildReport(frozen, B, planned, [stray])).toThrow('not a batch of these rows');
    const twice = records.slice(0, 1);
    expect(() => buildReport(frozen, B, planned, [...twice, ...twice])).toThrow('recorded twice');
    const again = twice.map((r) => ({ ...r, attempt: 2 as const }));
    expect(() => buildReport(frozen, B, planned, [...twice, ...again])).toThrow('recorded twice');
  });
});
