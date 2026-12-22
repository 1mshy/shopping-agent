// The figures of P2-J1 and the three decisions, by the rules fixed before the run (the design note's
// section 6, accepted by the orchestrator on 2026-12-22). A row counts once, in trial 1; later trials
// only say how stable a verdict is. A row with no verdict is not accepted, and is counted as such.
import type { MatchRelation } from '@agentic-dasher/shared';
import type { BRow } from './candidates.ts';
import type { Frozen, FrozenRow } from './freeze.ts';
import { type Proportion, proportion } from './limits.ts';
import type { Part } from './plan.ts';
import { SHAPES } from './rows.ts';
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

export interface Decisions {
  readonly opening: Opening;
  /** The count that decided: the worse of batched and alone. */
  readonly falseAccepts: number;
  readonly recovered: number;
  readonly shapesToClose: readonly string[];
  readonly ordinaryRowsKeepExact: boolean;
  readonly rulesExact: RulesExact;
}

export function openingOf(falseAccepts: number, recovered: number): Opening {
  if (falseAccepts >= RULES.closedFrom) return 'not_judged';
  if (falseAccepts > RULES.shipsAtMost) return 'close_shapes_and_retest';
  return recovered >= RULES.usefulFrom ? 'ships' : 'ships_no_gain_claimed';
}

export function rulesExactOf(b: Pick<BScore, 'confirm' | 'veto'>): RulesExact {
  const removes = (r: BReading) => r.removed.k >= RULES.wrongRemovedFrom;
  const passes = (r: BReading) => removes(r) && r.lost.k <= RULES.rightLostAtMost;
  if (passes(b.veto)) return 'veto';
  if (passes(b.confirm)) return 'confirm';
  return removes(b.veto) || removes(b.confirm) ? 'too_many_right_lost' : 'too_few_wrong_removed';
}

export function decisionsOf(batched: AScore, alone: AScore, b: BScore): Decisions {
  const falseAccepts = Math.max(batched.wrong.k, alone.wrong.k);
  const recovered = Math.min(batched.right.k, alone.right.k);
  const opening = openingOf(falseAccepts, recovered);
  const worst = (shape: string) =>
    Math.max(batched.wrongByShape[shape]?.k ?? 0, alone.wrongByShape[shape]?.k ?? 0);
  return {
    opening,
    falseAccepts,
    recovered,
    shapesToClose:
      opening === 'close_shapes_and_retest'
        ? SHAPES.filter((s) => worst(s) >= RULES.shapeClosedFrom)
        : [],
    ordinaryRowsKeepExact: b.ordinary.k <= RULES.ordinaryAtMost,
    rulesExact: rulesExactOf(b),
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
