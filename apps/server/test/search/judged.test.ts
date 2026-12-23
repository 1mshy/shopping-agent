// The two decisions of the judge's confirmation as pure functions (S§5.4, P2-J2): which rows are due
// and in what order, and what an answer makes of a verdict. Five properties hold them over every
// generated pair against a frozen copy of the matcher as it was before (main-t12.5/).
import {
  decideMatch,
  type MatchDecision,
  type MatchInput,
  type RankListing,
  rankResult,
} from '@agentic-dasher/core';
import { MATCH_RELATIONS, type MatchRelation } from '@agentic-dasher/shared';
import { describe, expect, it } from 'vitest';
import { decideMatch as mainDecides } from '../../../../packages/core/test/matching/main-t12.5/match.ts';
import { generatedPairs } from '../../../../packages/core/test/matching/readings.ts';
import {
  dueAs,
  dueForJudge,
  keepFirst,
  type RowVerdict,
  withAnswers,
} from '../../src/search/judged.ts';
import { JUDGE_MAX } from '../../src/search/model/judge.ts';

const of = (relation: MatchRelation, decidedBy: RowVerdict['decidedBy'], rule?: string) =>
  ({ relation, decidedBy, ...(rule === undefined ? {} : { rule }) }) satisfies RowVerdict;

const ORDINARY = of('unknown', 'rules', 'unconfirmed');
const TAKEN_BACK = of('unknown', 'rules', 'code_shorter');
const OPENED = of('unknown', 'rules', 'lenient_only');
const RULES_EXACT = of('exact', 'rules', 'designators');

describe('who is due', () => {
  it.each<[string, RowVerdict, ReturnType<typeof dueAs>]>([
    ['exact by title rules alone', RULES_EXACT, 'rules_exact'],
    ['unknown', ORDINARY, 'ordinary'],
    [
      'unknown, an identifier with a must-have not to compare',
      of('unknown', 'identifier'),
      'ordinary',
    ],
    ['an exact taken back: the code is shorter', TAKEN_BACK, 'taken_back'],
    ['an exact taken back: loosely named', of('unknown', 'rules', 'loosely_named'), 'taken_back'],
    ['a rejection opened', OPENED, 'opened'],
    ['exact by identifier', of('exact', 'identifier', 'gtin'), null],
    ['exact by a person', of('exact', 'person'), null],
    ['unknown by a person', of('unknown', 'person'), null],
    ['exact by the model', of('exact', 'model'), null],
    ['unknown by the model', of('unknown', 'model'), null],
    ['another variant by the rules', of('variant', 'rules', 'must_have'), null],
    ['another model by the rules', of('other_model', 'rules', 'model_differs'), null],
  ])('%s', (_, verdict, due) => {
    expect(dueAs(verdict)).toBe(due);
  });

  it('a row without a verdict is not due', () => {
    expect(dueAs(undefined)).toBeNull();
  });
});

const KINDS = {
  e: RULES_EXACT,
  u: ORDINARY,
  t: TAKEN_BACK,
  o: OPENED,
  i: of('exact', 'identifier'),
};
/** Rows by letter in read order, each with its place as its id. */
const choose = (letters: string) => {
  const rows = [...letters].map((letter, id) => ({ id, letter }));
  const chosen = dueForJudge(rows, (r) => ({
    id: r.id,
    verdict: KINDS[r.letter as keyof typeof KINDS],
  }));
  const text = (ids: readonly number[]) => ids.map((id) => letters[id]).join('');
  return {
    ids: chosen.rows.map((r) => r.id),
    keep: chosen.keep,
    order: text(chosen.rows.map((r) => r.id)),
    kept: text(chosen.keep),
  };
};

describe('the places and the two orders', () => {
  it('the prompt has them as P2-J1 measured them, the places another order', () => {
    const c = choose('oeituoeitu');
    expect([c.order, c.kept]).toEqual(['uutteeoo', 'eeuuttoo']);
    // Read order within a class, in both.
    expect(c.ids).toEqual([4, 9, 3, 8, 1, 6, 0, 5]);
    expect(c.keep).toEqual([1, 6, 4, 9, 3, 8, 0, 5]);
  });

  it.each([
    ['rules-only exact rows take the places first', `${'u'.repeat(15)}ee`, `${'u'.repeat(13)}ee`],
    [
      'then ordinary ones',
      `${'o'.repeat(8)}${'t'.repeat(8)}${'u'.repeat(12)}`,
      `${'u'.repeat(12)}ttt`,
    ],
    ['then those taken back', `${'o'.repeat(15)}t`, `t${'o'.repeat(14)}`],
    ['the 16th rules-only exact row has none', 'e'.repeat(16), 'e'.repeat(15)],
  ])('%s', (_, letters, order) => {
    const c = choose(letters);
    expect(c.order).toBe(order);
    expect(c.keep).toHaveLength(JUDGE_MAX);
    expect([...c.keep].sort((a, b) => a - b)).toEqual([...c.ids].sort((a, b) => a - b));
  });

  it('the first read of a class get its places', () => {
    expect(choose('e'.repeat(16)).ids).toEqual(Array.from({ length: 15 }, (_, i) => i));
  });

  it('nothing is due where identifiers decide', () => {
    expect(choose('iii')).toMatchObject({ ids: [], keep: [] });
  });
});

describe('what is kept of a batch that does not fit', () => {
  const send = (ids: readonly number[]) =>
    ids.map((listingId, i) => ({ id: `L${i + 1}`, listing: { listingId } }));

  it('goes by the order it is given, in the order of the prompt, numbered without a gap', () => {
    const rows = send([10, 20, 30, 40]);
    expect(keepFirst(rows, [30, 10, 20, 40], 2)).toEqual([
      { id: 'L1', listing: { listingId: 10 } },
      { id: 'L2', listing: { listingId: 30 } },
    ]);
    expect(keepFirst(rows, [30, 10, 20, 40], 1)).toEqual(send([30]));
    expect(keepFirst(rows, [30, 10, 20, 40], 0)).toEqual([]);
  });

  it('is the batch itself when all of it is kept, and its beginning without an order', () => {
    const rows = send([10, 20, 30]);
    expect(keepFirst(rows, [30, 20, 10], 3)).toBe(rows);
    expect(keepFirst(rows, undefined, 2)).toEqual(send([10, 20]));
  });

  it('a row the order does not name goes first', () => {
    expect(keepFirst(send([10, 20, 30]), [20, 30], 2)).toEqual(send([20, 30]));
  });

  it('never gives up a row while one of a lower class is left (every mix of six rows)', () => {
    const rank = 'euto';
    for (let n = 0; n < 4 ** 6; n++) {
      const letters = Array.from({ length: 6 }, (_, i) => rank[Math.floor(n / 4 ** i) % 4]).join(
        '',
      );
      const c = choose(letters);
      for (let k = 0; k <= 6; k++) {
        const kept = keepFirst(send(c.ids), c.keep, k).map((s) => s.listing.listingId);
        const worst = Math.max(-1, ...kept.map((id) => rank.indexOf(letters[id] as string)));
        const lost = c.ids.filter((id) => !kept.includes(id));
        const best = Math.min(4, ...lost.map((id) => rank.indexOf(letters[id] as string)));
        if (kept.length !== k || worst > best) throw new Error(`${letters}, ${k} kept: ${kept}`);
      }
    }
  });
});

describe('what an answer makes of a verdict', () => {
  const answered = (verdict: RowVerdict, relation: MatchRelation, decidedBy?: 'model' | 'person') =>
    withAnswers(new Map([[1, verdict]]), [
      { listingId: 1, relation, ...(decidedBy === undefined ? {} : { decidedBy }) },
    ]);

  it.each(MATCH_RELATIONS)('a rules-only exact row judged %s is that, by the model', (relation) => {
    const { verdicts, byModel } = answered(RULES_EXACT, relation);
    expect(verdicts.get(1)).toEqual({ relation, decidedBy: 'model' });
    expect(byModel).toBe(true);
  });

  it('a person the cache holds keeps the decision, and that is no model’s', () => {
    const { verdicts, byModel } = answered(RULES_EXACT, 'other_model', 'person');
    expect(verdicts.get(1)).toEqual({ relation: 'other_model', decidedBy: 'person' });
    expect(byModel).toBe(false);
  });

  it.each([of('exact', 'identifier'), of('exact', 'person'), of('variant', 'rules')])(
    'a decided row stands whatever an answer says ($relation by $decidedBy)',
    (verdict) => {
      const { verdicts, byModel } = answered(verdict, 'other_line');
      expect(verdicts.get(1)).toEqual(verdict);
      expect(byModel).toBe(false);
    },
  );

  it('a relation that is none, a row not of this search and a second answer are ignored', () => {
    const before = new Map([[1, RULES_EXACT]]);
    const { verdicts } = withAnswers(before, [
      { listingId: 1, relation: 'same' as MatchRelation },
      { listingId: 2, relation: 'exact' },
      { listingId: 1, relation: 'unknown' },
      { listingId: 1, relation: 'exact' },
    ]);
    expect([...verdicts]).toEqual([[1, { relation: 'unknown', decidedBy: 'model' }]]);
    expect(before.get(1)).toBe(RULES_EXACT);
  });
});

describe('over every generated pair, against the matcher as it was', () => {
  interface Case {
    readonly input: MatchInput;
    readonly main: MatchDecision;
    readonly now: RowVerdict;
    readonly sent: boolean;
  }
  const cases = generatedPairs().map(({ input }): Case => {
    const { relation, decidedBy, rule } = decideMatch(input, { openRejections: true });
    const now = { relation, decidedBy, rule };
    const { rows } = dueForJudge([now], (verdict) => ({ id: 1, verdict }));
    return {
      input,
      main: mainDecides(input, { openRejections: true }),
      now,
      sent: rows.length > 0,
    };
  });
  /** The row after the judge said this of it, or, with null, nothing. */
  const after = (c: Case, said: MatchRelation | null): RowVerdict => {
    const answers = c.sent && said !== null ? [{ listingId: 1, relation: said }] : [];
    return withAnswers(new Map([[1, c.now]]), answers).verdicts.get(1) as RowVerdict;
  };
  const first = (breaks: (c: Case) => boolean) => cases.find(breaks)?.input ?? null;
  const count = (is: (c: Case) => boolean) => cases.filter(is).length;

  it('the pairs hold each kind', () => {
    expect(cases.length).toBeGreaterThan(40_000);
    for (const due of ['rules_exact', 'ordinary', 'taken_back', 'opened'] as const) {
      expect(
        count((c) => dueAs(c.now) === due),
        due,
      ).toBeGreaterThan(100);
    }
    expect(
      count((c) => c.main.relation === 'exact' && c.main.decidedBy === 'identifier'),
    ).toBeGreaterThan(100);
  });

  it('1: a row that was answered is exact only by an identifier or where the judge said exact', () => {
    for (const said of MATCH_RELATIONS) {
      const breaks = (c: Case) => {
        const v = after(c, said);
        return v.relation === 'exact' && v.decidedBy !== 'identifier' && said !== 'exact';
      };
      expect(first(breaks), said).toBeNull();
    }
  });

  it('2: with no answer every row stands as main has it', () => {
    const breaks = (c: Case) => {
      const v = after(c, null);
      return v.relation !== c.main.relation || v.decidedBy !== c.main.decidedBy;
    };
    expect(first(breaks)).toBeNull();
  });

  it('3: what an identifier made exact is never sent', () => {
    expect(
      first((c) => c.sent && c.main.relation === 'exact' && c.main.decidedBy !== 'rules'),
    ).toBeNull();
  });

  it('4: a row is exact by title rules only where main says so, whatever the judge said', () => {
    for (const said of [null, ...MATCH_RELATIONS]) {
      const breaks = (c: Case) => {
        const v = after(c, said);
        const main = c.main.relation === 'exact' && c.main.decidedBy === 'rules';
        return v.relation === 'exact' && v.decidedBy === 'rules' && !main;
      };
      expect(first(breaks), String(said)).toBeNull();
    }
  });

  it('5: every row exact by title rules alone is sent, and one not answered still says rules', () => {
    const byRules = (c: Case) => c.main.relation === 'exact' && c.main.decidedBy === 'rules';
    expect(first((c) => byRules(c) && !c.sent)).toBeNull();
    expect(first((c) => byRules(c) && after(c, null).decidedBy !== 'rules')).toBeNull();
  });

  it('6: `unknown` said of any of the rows releases no price main sets apart', () => {
    const PRICES = [2_000, 10_000, 10_100, 10_200];
    const known = new Map<string, readonly number[]>();
    /** The places of the exact rows that are set apart as outliers. */
    const apart = (rows: readonly Pick<RankListing, 'verdict' | 'codeRelation'>[]) => {
      const key = JSON.stringify(rows);
      const found = known.get(key);
      if (found !== undefined) return found;
      const ranked = rankResult({
        intent: {
          ...{ currency: 'CAD', location: { country: 'CA', postalCode: null }, budget: null },
          ...{ conditions: ['new'], mustHave: [] },
        },
        listings: rows.map((row, i) => ({
          ...{ listingId: i + 1, storeId: i + 1, host: `shop-${i}.example.ca`, channel: 'retail' },
          ...{ condition: 'new', trustTier: 'known' },
          ...row,
          observation: {
            ...{ id: i + 1, observedAt: '2026-12-08T10:00:00.000Z', currency: 'CAD' },
            ...{ effective: PRICES[i] as number, landed: null, availability: 'in' },
          },
        })),
      });
      if (!ranked.ok) throw new Error(ranked.refusal.detail);
      const places = ranked.value.apart.flatMap((r) =>
        r.apart === 'outlier' ? [r.listingId - 1] : [],
      );
      known.set(key, places);
      return places;
    };
    const rows = cases.filter((c) => c.sent || c.now.relation === 'exact');
    let onMain = 0;
    let vouchersLost = 0;
    for (let at = 0; at + 4 <= rows.length; at++) {
      const four = rows.slice(at, at + 4);
      const main = apart(four.map((c) => ({ verdict: c.main })));
      onMain += main.length;
      for (let said = 0; said < 16; said++) {
        const verdicts = four.map((c, i) => after(c, said & (1 << i) ? 'unknown' : null));
        const now = apart(
          four.map((c, i) => ({
            verdict: verdicts[i] as RowVerdict,
            codeRelation: c.now.relation,
          })),
        );
        const released = main.filter((i) => !now.includes(i));
        if (released.length > 0) {
          throw new Error(
            `${said} releases ${released}: ${JSON.stringify(four.map((c) => c.input))}`,
          );
        }
        if (main.length > 0 && said >= 14) vouchersLost += 1;
      }
    }
    expect(Math.min(onMain, vouchersLost)).toBeGreaterThan(100);
  });
});
