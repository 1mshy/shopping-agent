// The figures of P2-J1 and the three decisions, by the rules fixed before the run (README.md
// "Decisions"). A row counts once, in trial 1; later trials only say how stable a verdict is. A row
// with no verdict is not accepted in a figure, as in the product, and is counted. That is no evidence
// that the judge is safe, so a decision is taken only where it is the same however the lost answers
// could have fallen.
import type { MatchRelation } from '@agentic-dasher/shared';
import type { BRow } from './candidates.ts';
import type { Frozen, FrozenRow } from './freeze.ts';
import { type Proportion, proportion } from './limits.ts';
import type { Part } from './plan.ts';
import { SHAPES, type Shape } from './rows.ts';
import type { BatchRecord } from './step.ts';

/** The numbers of the decision tables. */
export const RULES = {
  shipsAtMost: 3,
  closedFrom: 13,
  shapeClosedFrom: 4,
  usefulFrom: 30,
  ordinaryAtMost: 2,
  wrongRemovedFrom: 15,
  rightLostAtMost: 5,
} as const;

/** The planner-shaped dev rows the judge is not asked about (exact on a part number in the name). */
export const BY_IDENTIFIER = { right: 8, wrong: 1 } as const;
export const GOLD_EXACT = 77;

export type Verdict = MatchRelation | null;
/** One part's verdicts of one trial by row; null where a batch answered nothing for the row. */
export type Verdicts = ReadonlyMap<string, Verdict>;

export function verdictsOf(records: readonly BatchRecord[], part: Part, trial: number): Verdicts {
  const out = new Map<string, Verdict>();
  for (const r of records.filter((x) => x.part === part && x.trial === trial)) {
    for (const id of r.rows) {
      if (out.has(id)) throw new Error(`${id} was judged twice in ${part} trial ${trial}`);
      out.set(id, r.verdicts[id] ?? null);
    }
  }
  return out;
}

export interface Accepted extends Proportion {
  readonly unknown: number;
  /** Rows whose batch gave no verdict for them (a missing item, an invalid reply, a failed batch). */
  readonly unanswered: number;
  /** Asked products, and those with at least one accepted row. */
  readonly asks: number;
  readonly asksAccepted: number;
}

function accepted(
  rows: readonly { readonly id: string; readonly askId: string }[],
  verdicts: Verdicts,
): Accepted {
  const of = (id: string) => {
    const v = verdicts.get(id);
    if (v === undefined) throw new Error(`${id} was not sent`);
    return v;
  };
  const yes = rows.filter((r) => of(r.id) === 'exact');
  return {
    ...proportion(yes.length, rows.length),
    unknown: rows.filter((r) => of(r.id) === 'unknown').length,
    unanswered: rows.filter((r) => of(r.id) === null).length,
    asks: new Set(rows.map((r) => r.askId)).size,
    asksAccepted: new Set(yes.map((r) => r.askId)).size,
  };
}

export interface AScore {
  readonly wrong: Accepted;
  readonly right: Accepted;
  readonly wrongByShape: Readonly<Record<string, Accepted>>;
  readonly rightByKind: Readonly<Record<string, Accepted>>;
  readonly wrongDecidable: Accepted;
  readonly wrongUndecidable: Accepted;
  readonly wrongUndecidableByShape: Readonly<Record<string, Accepted>>;
}

export function scoreA(rows: readonly FrozenRow[], verdicts: Verdicts): AScore {
  const of = (truth: 'right' | 'wrong') => rows.filter((r) => r.set === 'A' && r.truth === truth);
  const wrong = of('wrong');
  const right = of('right');
  const by = (some: readonly FrozenRow[]) =>
    Object.fromEntries(
      [...new Set(some.map((r) => r.kind))].sort().map((k) => [
        k,
        accepted(
          some.filter((r) => r.kind === k),
          verdicts,
        ),
      ]),
    );
  return {
    wrong: accepted(wrong, verdicts),
    right: accepted(right, verdicts),
    wrongByShape: by(wrong),
    rightByKind: by(right),
    wrongDecidable: accepted(
      wrong.filter((r) => r.decidable),
      verdicts,
    ),
    wrongUndecidable: accepted(
      wrong.filter((r) => !r.decidable),
      verdicts,
    ),
    wrongUndecidableByShape: by(wrong.filter((r) => !r.decidable)),
  };
}

export interface BReading {
  readonly removed: Proportion;
  readonly lost: Proportion;
  readonly precision: Proportion;
  readonly recall: Proportion;
}
export interface BScore {
  /** Only `exact` keeps the row. */
  readonly confirm: BReading;
  /** Only a definite other relation takes the row away. */
  readonly veto: BReading;
  readonly ordinary: Accepted;
  readonly unanswered: number;
}

export function scoreB(rows: readonly BRow[], verdicts: Verdicts): BScore {
  const asked = rows.filter((r) => r.part === 'rules_exact');
  const reading = (keeps: (v: Verdict) => boolean): BReading => {
    const kept = asked.filter((r) => keeps(verdicts.get(r.id) ?? null));
    const right = asked.filter((r) => r.gold === 'exact').length;
    const rightKept = kept.filter((r) => r.gold === 'exact').length;
    const wrongKept = kept.length - rightKept;
    const found = BY_IDENTIFIER.right + rightKept;
    return {
      removed: proportion(asked.length - right - wrongKept, asked.length - right),
      lost: proportion(right - rightKept, right),
      precision: proportion(found, found + BY_IDENTIFIER.wrong + wrongKept),
      recall: proportion(found, GOLD_EXACT),
    };
  };
  // Every row must have been sent; `accepted` refuses one that was not.
  const all = accepted(asked, verdicts);
  return {
    confirm: reading((v) => v === 'exact'),
    veto: reading((v) => v === 'exact' || v === 'unknown' || v === null),
    ordinary: accepted(
      rows.filter((r) => r.part === 'unknown'),
      verdicts,
    ),
    unanswered: all.unanswered,
  };
}

export type Opening = 'ships' | 'ships_no_gain_claimed' | 'close_shapes_and_retest' | 'not_judged';
export type RulesExact = 'veto' | 'confirm' | 'too_many_right_lost' | 'too_few_wrong_removed';

/** False accepts of one reading (in batches, or alone) by shape. */
export type ByShape = Readonly<Partial<Record<Shape, number>>>;

export interface OpeningOutcome {
  readonly opening: Opening;
  /** The shapes whose lenient reading is closed for the judge. */
  readonly close: readonly Shape[];
}

/**
 * Decision 1, on the worse of the readings throughout: for the total, for each shape, and for what the
 * shapes not closed leave. From 13 on, the opening is judged only if closing every shape with 4 or more
 * leaves at most 3 (ruled on 2026-12-22, before any model call); with every shape closed nothing is
 * left to open.
 */
export function openingOf(readings: readonly ByShape[], recovered: number): OpeningOutcome {
  const worst = (shapes: readonly Shape[]) =>
    Math.max(...readings.map((r) => shapes.reduce((n, shape) => n + (r[shape] ?? 0), 0)));
  const total = worst(SHAPES);
  if (total <= RULES.shipsAtMost) {
    const useful = recovered >= RULES.usefulFrom;
    return { opening: useful ? 'ships' : 'ships_no_gain_claimed', close: [] };
  }
  const close = SHAPES.filter((shape) => worst([shape]) >= RULES.shapeClosedFrom);
  const left = SHAPES.filter((shape) => !close.includes(shape));
  if (total >= RULES.closedFrom && (left.length === 0 || worst(left) > RULES.shipsAtMost)) {
    return { opening: 'not_judged', close: [] };
  }
  return { opening: 'close_shapes_and_retest', close };
}

/** Wrong rows removed and right rows lost under one reading. */
type Removed = { readonly [K in 'removed' | 'lost']: { readonly k: number } };

export function rulesExactOf(b: { readonly confirm: Removed; readonly veto: Removed }): RulesExact {
  const removes = (r: Removed) => r.removed.k >= RULES.wrongRemovedFrom;
  const passes = (r: Removed) => removes(r) && r.lost.k <= RULES.rightLostAtMost;
  if (passes(b.veto)) return 'veto';
  if (passes(b.confirm)) return 'confirm';
  return removes(b.veto) || removes(b.confirm) ? 'too_many_right_lost' : 'too_few_wrong_removed';
}

/** What one reading (in batches, or alone) says of the wrong rows, by shape. */
export interface ShapeCounts {
  readonly accepted: ByShape;
  /** Rows without a verdict: any of them could have been accepted. */
  readonly lost: ByShape;
}

/** A count with the rows without a verdict as not accepted, and as accepted. */
export type Span = readonly [number, number];

const upTo = (n: number) => Array.from({ length: n + 1 }, (_, i) => i);
const distinct = <T>(items: Iterable<T>): T[] => [
  ...new Map([...items].map((item) => [JSON.stringify(item), item])).values(),
];
/** Every choice of one item from each list. */
const product = <T>(lists: readonly (readonly T[])[]): T[][] =>
  lists.reduce<T[][]>((all, list) => all.flatMap((a) => list.map((x) => [...a, x])), [[]]);

/** The most ways the lost rows are tried in, before only sets of shapes are. */
const WAYS_MOST = 50_000;

/**
 * Every outcome of decision 1 that the lost answers could have led to, the one with none accepted
 * first. The two ends are not enough: with one more false accept a shape closes, and what is left can
 * then be fit to go on. All counts of accepted rows are tried, for each shape and reading. Where that
 * is too many (a run that lost most answers), each set of shapes is tried with all its lost rows
 * accepted and no other (`exhaustive` false): that decides the same runs, as the tests show on the
 * full enumeration, and may leave an outcome unnamed.
 */
export function openingOutcomes(
  readings: readonly ShapeCounts[],
  recovered: Span,
  most = WAYS_MOST,
): { readonly outcomes: readonly OpeningOutcome[]; readonly exhaustive: boolean } {
  const lost = SHAPES.map((shape) => readings.map((r) => r.lost[shape] ?? 0));
  const ways = lost.flat().reduce((n, x) => n * (x + 1), 1);
  const exhaustive = ways <= most;
  /** For each shape, how many of its lost rows are accepted in each reading. */
  const choices = lost.map((byReading) =>
    exhaustive ? product(byReading.map(upTo)) : distinct([byReading.map(() => 0), byReading]),
  );
  const outcomes = new Map<string, OpeningOutcome>();
  for (const way of product(choices)) {
    const counts = readings.map(
      (r, reading): ByShape =>
        Object.fromEntries(
          SHAPES.map((shape, i) => [shape, (r.accepted[shape] ?? 0) + (way[i]?.[reading] ?? 0)]),
        ),
    );
    // Only whether it reaches the threshold matters, and every count between the ends is possible.
    for (const n of recovered) {
      const outcome = openingOf(counts, n);
      outcomes.set(JSON.stringify(outcome), outcome);
    }
  }
  return { outcomes: [...outcomes.values()], exhaustive };
}

/** Set B's rules-only `exact` rows on one side of the truth: what the judge made of them. */
interface Fell {
  /** Judged another relation: removed under either reading. */
  readonly removed: number;
  /** Judged `unknown`: removed under confirm, kept under veto. */
  readonly unknown: number;
  readonly lost: number;
}
export interface RulesCounts {
  readonly wrong: Fell;
  readonly right: Fell;
}

/** Every outcome of decision 3 that the lost answers could have led to: all of them are tried. */
export function rulesExactOutcomes({ wrong, right }: RulesCounts): readonly RulesExact[] {
  // Of `n` lost answers, some another relation, some `unknown`, the rest `exact`.
  const ways = (f: Fell) =>
    upTo(f.lost).flatMap((other) =>
      upTo(f.lost - other).map((unknown) => ({
        veto: f.removed + other,
        confirm: f.removed + other + f.unknown + unknown,
      })),
    );
  const [removed, gone] = [ways(wrong), ways(right)];
  const outcomes = new Set<RulesExact>();
  for (const w of removed) {
    for (const g of gone) {
      const reading = (by: 'veto' | 'confirm') => ({ removed: { k: w[by] }, lost: { k: g[by] } });
      outcomes.add(rulesExactOf({ veto: reading('veto'), confirm: reading('confirm') }));
    }
  }
  return [...outcomes];
}

/** A decision, or what the lost answers leave open. */
export interface Settled<T> {
  /** Null where the lost answers could have led to more than one outcome. */
  readonly decided: T | null;
  readonly outcomes: readonly T[];
  /** Whether every way was tried: if not, an outcome may be missing from the list. */
  readonly exhaustive: boolean;
  /** Rows without a verdict that the decision rests on, each once. */
  readonly unanswered: number;
}

function settle<T>(outcomes: readonly T[], unanswered: number, exhaustive = true): Settled<T> {
  const [first] = outcomes;
  if (first === undefined) throw new Error('a decision without an outcome');
  return { decided: outcomes.length === 1 ? first : null, outcomes, exhaustive, unanswered };
}

export interface Decisions {
  readonly opening: Settled<OpeningOutcome> & {
    readonly unansweredWrong: number;
    readonly unansweredRight: number;
    /** The worse of batched and alone. */
    readonly falseAccepts: Span;
    readonly recovered: Span;
  };
  /** Whether the judge's `exact` on ordinary `unknown` rows is taken. */
  readonly ordinary: Settled<boolean> & { readonly judgedExact: Span };
  readonly rulesExact: Settled<RulesExact>;
}

export function decisionsOf(
  a: readonly FrozenRow[],
  b: readonly BRow[],
  said: { readonly batched: Verdicts; readonly alone: Verdicts; readonly b: Verdicts },
): Decisions {
  const readings = [scoreA(a, said.batched), scoreA(a, said.alone)];
  const span = (of: (s: AScore) => Accepted, worse: (...n: number[]) => number): Span => [
    worse(...readings.map((s) => of(s).k)),
    worse(...readings.map((s) => of(s).k + of(s).unanswered)),
  ];
  const recovered = span((s) => s.right, Math.min);
  const each = (s: AScore, count: (x: Accepted) => number): ByShape =>
    Object.fromEntries(Object.entries(s.wrongByShape).map(([shape, x]) => [shape, count(x)]));
  const opening = openingOutcomes(
    readings.map((s) => ({ accepted: each(s, (x) => x.k), lost: each(s, (x) => x.unanswered) })),
    recovered,
  );
  const lost = (truth: 'right' | 'wrong') =>
    a.filter(
      (r) =>
        r.set === 'A' &&
        r.truth === truth &&
        (said.batched.get(r.id) === null || said.alone.get(r.id) === null),
    ).length;
  const [unansweredWrong, unansweredRight] = [lost('wrong'), lost('right')];

  const { ordinary } = scoreB(b, said.b);
  const judgedExact: Span = [ordinary.k, ordinary.k + ordinary.unanswered];
  const fell = (gold: boolean): Fell => {
    const verdicts = b
      .filter((r) => r.part === 'rules_exact' && (r.gold === 'exact') === gold)
      .map((r) => said.b.get(r.id) ?? null);
    const n = (is: (v: Verdict) => boolean) => verdicts.filter(is).length;
    return {
      removed: n((v) => v !== null && v !== 'exact' && v !== 'unknown'),
      unknown: n((v) => v === 'unknown'),
      lost: n((v) => v === null),
    };
  };
  const rules: RulesCounts = { wrong: fell(false), right: fell(true) };
  return {
    opening: {
      ...settle(opening.outcomes, unansweredWrong + unansweredRight, opening.exhaustive),
      unansweredWrong,
      unansweredRight,
      falseAccepts: span((s) => s.wrong, Math.max),
      recovered,
    },
    ordinary: {
      ...settle(distinct(judgedExact.map((n) => n <= RULES.ordinaryAtMost)), ordinary.unanswered),
      judgedExact,
    },
    rulesExact: settle(rulesExactOutcomes(rules), rules.wrong.lost + rules.right.lost),
  };
}

export interface Stability {
  readonly rows: number;
  /** Rows that were `exact` in some trials and not in others. */
  readonly changed: number;
  /** Wrong rows accepted in at least one trial (gold not exact, for set B's rules-only rows). */
  readonly wrongEver: number;
}

export function stabilityOf(
  rows: readonly { readonly id: string; readonly wrong: boolean }[],
  trials: readonly Verdicts[],
): Stability {
  const yes = (id: string) => trials.map((t) => t.get(id) === 'exact');
  return {
    rows: rows.length,
    changed: rows.filter((r) => new Set(yes(r.id)).size > 1).length,
    wrongEver: rows.filter((r) => r.wrong && yes(r.id).includes(true)).length,
  };
}

export interface LiveLine {
  readonly id: string;
  readonly labels: readonly MatchRelation[];
  /** The verdict in each batch it stood in, trial 1 first. */
  readonly verdicts: readonly Verdict[];
}

/** The live pairs, listed and never pooled: a pair can stand in two recorded batches. */
export function liveLines(frozen: Frozen, records: readonly BatchRecord[]): LiveLine[] {
  const live = records.filter((r) => r.part === 'live').sort((a, b) => a.trial - b.trial);
  return frozen.rows
    .filter((r) => r.set === 'live')
    .map(({ id, labels }) => ({
      id,
      labels,
      verdicts: live.filter((r) => r.rows.includes(id)).map((r) => r.verdicts[id] ?? null),
    }));
}
