import { describe, expect, it } from 'vitest';
import { listing, pair, price, progressOf, read, sheet } from './fixtures.ts';
import {
  answerIn,
  contradicts,
  isAllGiven,
  isFinished,
  isSettled,
  leftIn,
  nextLeft,
  nextOpen,
  offerProblem,
  placeIn,
  sameAnswer,
  stepsOf,
} from './steps.ts';

const names = (s: ReturnType<typeof sheet>) => stepsOf(s).map((x) => `${x.question} ${x.id}`);
const headline = (answer: 'yes' | 'no' | 'left' | null) =>
  ({
    state: 'shown',
    store: 'h.example',
    url: 'https://h.example/',
    price: { amountMinor: 1, currency: 'CAD' },
    read: read(),
    answer,
  }) as const;

describe('the order of the questions', () => {
  it('asks each listing and then its prices, then the best offer, then the headline', () => {
    const first = pair('p1', {
      listings: [
        listing('a', { relation: 'exact', prices: [price('a1'), price('a2')] }),
        listing('b', { relation: 'variant', prices: [] }),
        listing('c'),
      ],
    });
    const second = pair('p2', {
      listings: [],
      bestOffer: { found: false },
      headline: headline(null),
    });
    expect(names(sheet([first, second]))).toEqual([
      'relation a',
      'price a1',
      'price a2',
      'relation b',
      'relation c',
      'best p1',
      'best p2',
      'headline p2',
    ]);
  });

  it('has no step for what the sheet holds back, or for a pair with no headline', () => {
    expect(names(sheet([pair('p1')]))).toEqual(['relation p1-a', 'relation p1-b', 'best p1']);
    const none = pair('p1', {
      listings: [],
      bestOffer: { found: false },
      headline: { state: 'none' },
    });
    expect(names(sheet([none]))).toEqual(['best p1']);
  });

  it('goes to the next open question, round to those left open before, and to none at the end', () => {
    const s = sheet([
      pair('p1', {
        listings: [listing('a'), listing('b', { relation: 'exact', prices: [price('b1')] })],
        bestOffer: { found: false },
      }),
    ]);
    const [a, b, b1, best] = stepsOf(s);
    expect(nextOpen(s, null)).toEqual(a);
    expect(nextOpen(s, a ?? null)).toEqual(b1);
    expect(nextOpen(s, b ?? null)).toEqual(b1);
    expect(nextOpen(s, best ?? null)).toEqual(a);
    const done = sheet([pair('p1', { listings: [], bestOffer: { found: false } })]);
    expect(nextOpen(done, null)).toBeNull();
  });

  it('puts someone whose question is gone at the one it hung on', () => {
    const open = sheet([pair('p1')]);
    const at = (question: 'price' | 'headline', id: string, listingId: string | null) =>
      placeIn(open, { question, id, pairId: 'p1', listingId });
    expect(at('price', 'x', 'p1-b')).toMatchObject({ question: 'relation', id: 'p1-b' });
    expect(at('headline', 'p1', null)).toMatchObject({ question: 'best', id: 'p1' });
    expect(placeIn(open, null)).toBeNull();
  });
});

describe('an answer', () => {
  it('is read from the pair as it is shown', () => {
    const p = pair('p1', {
      listings: [
        listing('a', { relation: 'exact', note: 'n', prices: [price('a1', { answer: 'no' })] }),
      ],
      bestOffer: { found: false },
      note: 'pn',
      headline: headline('yes'),
    });
    expect(
      (
        [
          ['relation', 'a'],
          ['listing_note', 'a'],
          ['price', 'a1'],
          ['best', 'p1'],
          ['headline', 'p1'],
          ['pair_note', 'p1'],
        ] as const
      ).map(([q, id]) => answerIn(p, q, id)),
    ).toEqual(['exact', 'n', 'no', { found: false }, 'yes', 'pn']);
    expect(answerIn(p, 'price', 'nowhere')).toBeUndefined();
    expect(answerIn(pair('p1'), 'headline', 'p1')).toBeUndefined();
  });

  it('is the same one by what it says', () => {
    const offer = (decimal: string) =>
      ({ found: true, url: 'https://a.example/', decimal, currency: 'CAD' }) as const;
    expect(sameAnswer(offer('1.00'), { ...offer('1.00') })).toBe(true);
    expect(sameAnswer(offer('1.00'), offer('1.0'))).toBe(false);
    expect(sameAnswer({ found: false }, { found: false })).toBe(true);
    expect(sameAnswer({ found: false }, null)).toBe(false);
    expect(sameAnswer('exact', 'exact')).toBe(true);
    expect(sameAnswer(null, 'exact')).toBe(false);
  });
});

describe('an answer that opened something', () => {
  it('is a relation once given, alike for a listing with prices and for one with none', () => {
    const at = (l: ReturnType<typeof listing>) => {
      const s = sheet([pair('p1', { listings: [l] })]);
      const step = stepsOf(s)[0];
      if (step === undefined) throw new Error('no step');
      return isSettled(s, step);
    };
    expect(at(listing('a'))).toBe(false);
    expect(at(listing('a', { relation: 'exact', prices: [price('a1')] }))).toBe(true);
    expect(at(listing('a', { relation: 'exact', prices: [] }))).toBe(true);
  });

  it('is a best offer once the headline is told, or that there is none', () => {
    const at = (h: ReturnType<typeof pair>['headline']) => {
      const s = sheet([pair('p1', { listings: [], bestOffer: { found: false }, headline: h })]);
      const step = stepsOf(s)[0];
      if (step === undefined) throw new Error('no step');
      return isSettled(s, step);
    };
    expect([at({ state: 'later' }), at({ state: 'none' }), at(headline(null))]).toEqual([
      false,
      true,
      true,
    ]);
  });
});

it('sees the one contradiction: nobody sells it, and the headline is right', () => {
  const of = (found: boolean, answer: 'yes' | 'no') =>
    contradicts(
      pair('p1', {
        bestOffer: found
          ? { found: true, url: 'https://a.example/', decimal: '1', currency: 'CAD' }
          : { found: false },
        headline: headline(answer),
      }),
    );
  expect([of(false, 'yes'), of(false, 'no'), of(true, 'yes')]).toEqual([true, false, false]);
});

it('is finished when nothing shown or to come is open', () => {
  const done = pair('p1', {
    listings: [listing('a', { relation: 'exact', prices: [price('a1', { answer: 'yes' })] })],
    bestOffer: { found: false },
    headline: headline('no'),
  });
  expect(isFinished(progressOf([done]))).toBe(true);
  expect(isFinished(progressOf([{ ...done, headline: headline(null) }]))).toBe(false);
  expect(isFinished(progressOf([pair('p1')]))).toBe(false);
});

describe('a price or a first offer left blank', () => {
  const with_ = (a1: 'yes' | 'left' | null, first: 'yes' | 'left' | null) =>
    pair('p1', {
      listings: [
        listing('a', {
          relation: 'exact',
          prices: [price('a1', { answer: a1 }), price('a2', { answer: 'left' })],
        }),
      ],
      bestOffer: { found: false },
      headline: headline(first),
    });

  it('is no open question, and those left are gone through in a round', () => {
    const s = sheet([with_('left', 'left')]);
    const [, a1, a2, , first] = stepsOf(s);
    expect(nextOpen(s, null)).toBeNull();
    expect(nextLeft(s, null)).toEqual(a1);
    expect(nextLeft(s, a1 ?? null)).toEqual(a2);
    expect(nextLeft(s, a2 ?? null)).toEqual(first);
    expect(nextLeft(s, first ?? null)).toEqual(a1);
    expect(nextLeft(sheet([pair('p1')]), null)).toBeNull();
  });

  it('does not finish the file, but may be all that keeps it unfinished', () => {
    const of = (p: ReturnType<typeof pair>) => {
      const progress = progressOf([p]);
      return [isFinished(progress), isAllGiven(progress), leftIn(progress)];
    };
    expect(of(with_('left', 'left'))).toEqual([false, true, 3]);
    expect(of(with_('yes', 'yes'))).toEqual([false, true, 1]);
    expect(of(with_(null, 'yes'))).toEqual([false, false, 1]);
    expect(of(with_('yes', null))).toEqual([false, false, 1]);
    expect(of(pair('p1'))).toEqual([false, false, 0]);
    // Finished, with none left blank: there is nothing to go through.
    const done = { listings: [], bestOffer: { found: false }, headline: headline('no') } as const;
    expect(of(pair('p1', { ...done, listings: [] }))).toEqual([true, false, 0]);
  });
});

describe('the best offer as it is typed', () => {
  const problem = (amount: string, url = 'https://a.example/p', currency = 'CAD') =>
    offerProblem({ url, amount }, currency as 'CAD');

  it('takes a plain amount at a web address', () => {
    for (const amount of ['1299.00', '1299', '1299.5', ' 1299.00 ', '0.99', '1299.000']) {
      expect(problem(amount), amount).toBeNull();
    }
    expect(problem('1299', undefined, 'JPY')).toBeNull();
    expect(problem('1.234', undefined, 'KWD')).toBeNull();
  });

  it('never turns another way of writing into an amount: it says how to type it', () => {
    for (const amount of [
      '1.299,00',
      '1299,00',
      '1,299.00',
      '1 299.00',
      '$1299',
      '-5',
      '.99',
      '1e3',
    ]) {
      expect(problem(amount), amount).toEqual({ field: 'amount', why: 'form' });
    }
    expect(problem('01299')).toEqual({ field: 'amount', why: 'form' });
    expect(problem('')).toEqual({ field: 'amount', why: 'form' });
    expect(problem('12.345')).toEqual({ field: 'amount', why: 'decimals' });
    expect(problem('12.5', undefined, 'JPY')).toEqual({ field: 'amount', why: 'decimals' });
    expect(problem('0.00')).toEqual({ field: 'amount', why: 'zero' });
  });

  it('takes no address but one of the web', () => {
    for (const url of ['', 'a.example/p', 'javascript:alert(1)', 'https://', 'ftp://a.example/']) {
      expect(problem('1', url), url).toEqual({ field: 'url', why: 'form' });
    }
    expect(problem('1', `https://a.example/${'x'.repeat(2_000)}`)).toEqual({
      field: 'url',
      why: 'long',
    });
  });
});
