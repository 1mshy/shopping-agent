// What the judge decides in a search (S§5.4 tier 3, P2-J2), as pure functions: which rows it is
// asked about, which of them keep their place when not all fit, and what its answer makes of a row.
//
// It is asked about what the code tiers leave `unknown`, and to confirm what they call `exact` by the
// title rules alone. Its answer replaces their verdict; where it gives none, for whatever reason,
// their verdict stands, and an `exact` kept so says `rules`, never `model`. What an identifier or a
// person decided is not asked about and not changed.
import { isRulesOnlyExact } from '@agentic-dasher/core';
import { MATCH_RELATIONS, type MatchRelation } from '@agentic-dasher/shared';
import { JUDGE_MAX } from './model/judge.ts';
import type { Judged } from './types.ts';

/** A row's verdict; the matcher's `rule` while the verdict is the matcher's. */
export interface RowVerdict {
  readonly relation: MatchRelation;
  readonly decidedBy: 'identifier' | 'rules' | 'model' | 'person';
  readonly rule?: string;
}

/**
 * Why a row is due: `exact` by the title rules alone; `unknown`; an `exact` the matcher took back;
 * a rejection it opened for the judge (S§5.4 "Two readings").
 */
export type Due = 'rules_exact' | 'ordinary' | 'taken_back' | 'opened';

/** The order in the prompt: the one P2-J1 measured the judge on. */
const PROMPT_ORDER: readonly Due[] = ['ordinary', 'taken_back', 'rules_exact', 'opened'];
/** Who keeps a place when more are due than fit, by number, input tokens or money. */
const KEEP_ORDER: readonly Due[] = ['rules_exact', 'ordinary', 'taken_back', 'opened'];

/** Why the judge is asked about a row; null when it is not. */
export function dueAs(verdict: RowVerdict | undefined): Due | null {
  if (verdict === undefined) return null;
  if (isRulesOnlyExact(verdict)) return 'rules_exact';
  const { relation, decidedBy, rule } = verdict;
  if (relation !== 'unknown' || decidedBy === 'person' || decidedBy === 'model') return null;
  if (rule === 'lenient_only') return 'opened';
  return rule === 'code_shorter' || rule === 'loosely_named' ? 'taken_back' : 'ordinary';
}

/**
 * The rows the judge is asked about, at most JUDGE_MAX, in the order of the prompt, and their ids in
 * the order they keep their place, the first to keep it first. Both are in read order within a class.
 */
export function dueForJudge<Row>(
  read: readonly Row[],
  of: (row: Row) => { readonly id: number; readonly verdict: RowVerdict | undefined },
): { readonly rows: readonly Row[]; readonly keep: readonly number[] } {
  const due = read.flatMap((row) => {
    const { id, verdict } = of(row);
    const as = dueAs(verdict);
    return as === null ? [] : [{ row, id, as }];
  });
  const by = (order: readonly Due[]) => (a: { as: Due }, b: { as: Due }) =>
    order.indexOf(a.as) - order.indexOf(b.as);
  const kept = due.toSorted(by(KEEP_ORDER)).slice(0, JUDGE_MAX);
  const rows = due.filter((d) => kept.includes(d)).sort(by(PROMPT_ORDER));
  return { rows: rows.map((d) => d.row), keep: kept.map((d) => d.id) };
}

/**
 * The `n` rows of a batch that keep their place, in the batch's order and numbered L1 to Ln. `keep`
 * is `dueForJudge`'s; a row it does not name goes first, and without it the batch is cut from its end.
 */
export function keepFirst<
  Sent extends { readonly id: string; readonly listing: { readonly listingId: number } },
>(send: readonly Sent[], keep: readonly number[] | undefined, n: number): readonly Sent[] {
  if (n >= send.length) return send;
  if (keep === undefined) return send.slice(0, n);
  const place = (s: Sent) => {
    const at = keep.indexOf(s.listing.listingId);
    return at === -1 ? keep.length : at;
  };
  const kept = new Set(send.toSorted((a, b) => place(a) - place(b)).slice(0, n));
  return send.filter((s) => kept.has(s)).map((s, i) => ({ ...s, id: `L${i + 1}` }));
}

/**
 * The verdicts with the judge's answers in place of the code tiers', for the rows that are due and no
 * other. `byModel`: a verdict of the model was taken (a person's the cache holds is not the model's).
 */
export function withAnswers(
  verdicts: ReadonlyMap<number, RowVerdict>,
  answers: readonly Judged[],
): { readonly verdicts: Map<number, RowVerdict>; readonly byModel: boolean } {
  const out = new Map(verdicts);
  let byModel = false;
  for (const { listingId, relation, decidedBy } of answers) {
    if (dueAs(out.get(listingId)) === null || !MATCH_RELATIONS.includes(relation)) continue;
    out.set(listingId, { relation, decidedBy: decidedBy === 'person' ? 'person' : 'model' });
    if (decidedBy !== 'person') byModel = true;
  }
  return { verdicts: out, byModel };
}
