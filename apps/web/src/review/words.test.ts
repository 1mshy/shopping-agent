// What the page says an answer means, held against the rule that a file carries (`review.rule`). The
// sheet does not say which format a file is of, so the page's words have to be true of both.
//
// Each case is a piece of the rule, word for word, and what of the page answers to it. When a rule is
// changed, this fails: read the page's words against the new one before changing the case.
import { describe, expect, it } from 'vitest';
import { w } from './words.ts';

// Not imported by a literal: the types of the web know no Node, which the eval's code is written for.
const file = '../../../../evals/search/lib/review.ts';
const evalsReview = new URL(file, import.meta.url).href;
const { REVIEW_RULE, REVIEW_VERSION, UNREAD_VERSION } = (await import(evalsReview)) as {
  readonly REVIEW_RULE: string;
  readonly REVIEW_VERSION: number;
  readonly UNREAD_VERSION: number;
};

/** As a file of format 5 carries it (evals/search/lib/review.ts before format 6). */
const RULE_5 =
  'priceCorrect, for each of its offers: yes when the price is the page item price for the variant shown, in the currency the store bills in; unclear when the page has changed, is gone or cannot be read. An unclear price and a relation of unknown count as not correct, so review soon after the run. bestOffer: the lowest item price of the product, new and in stock, in the market currency, that you can find by any means, this run included; found: false when nobody sells it there. headlineRight: yes when the headline is the product (as relation: exact) at its page price; an unclear headline counts as not found.';

interface Case {
  readonly rule: string;
  readonly page: readonly string[];
}
const { judgedBy } = w;
const OPEN = 'leave this question open';
const NOT_SHOWN = 'This page does not show that answer yet, nor whether it was kept.';

const PRICE_6: readonly Case[] = [
  {
    rule: 'priceCorrect, for every price of every listing: yes when the price is the page item price for the variant shown, in the currency the store bills in, as the store stated it when it was read.',
    page: ['For the version shown, in the currency the shop bills in.', 'when the price was read'],
  },
  {
    rule: 'Judge that by read, what the store answered then: yes when it shows this price for this variant, although the page says another today; no when it shows that the figure is something else (another variant, a struck-out price, a price per unit or a month).',
    page: [
      'by what the shop answered when the price was read, also when its page shows another price today',
      NOT_SHOWN,
      OPEN,
    ],
  },
  {
    rule: 'Where read was not kept or does not settle it, judge by the page of today: unclear when the page has changed, is gone or cannot be read.',
    page: [NOT_SHOWN, OPEN],
  },
  {
    rule: 'read shows the text around the place the price was read from (its priceFrom says how sure that is), where the store stated the currency, what a buyer saw of the page around this figure, and other prices a buyer saw; inVisibleText says whether the visible text held this price at all.',
    page: [NOT_SHOWN],
  },
  {
    rule: 'OPEN, for the owner of the project to rule, and until then leave the label blank with a note: what to answer when the product data states this price and the visible page asked another price at the time; and whether a yes may be given where nothing but product data was read (inVisibleText null).',
    page: [OPEN],
  },
];
const HEADLINE_6: readonly Case[] = [
  {
    rule: 'headlineRight: yes when the headline is the product (as relation: exact) at its page price, judged by its read as above; an unclear headline counts as not found.',
    page: [
      '“Yes” when it is the product asked for, at the item price on its page',
      '“Unclear” counts as not found',
      'by what the shop answered when the price was read',
      NOT_SHOWN,
      OPEN,
    ],
  },
];
const PRICE_5: readonly Case[] = [
  {
    rule: 'priceCorrect, for each of its offers: yes when the price is the page item price for the variant shown, in the currency the store bills in; unclear when the page has changed, is gone or cannot be read.',
    page: [
      'For the version shown, in the currency the shop bills in.',
      'by the page as it is now. “Unclear” when the page has changed since, is gone or cannot be read.',
    ],
  },
];
const HEADLINE_5: readonly Case[] = [
  {
    rule: 'headlineRight: yes when the headline is the product (as relation: exact) at its page price; an unclear headline counts as not found.',
    page: [
      '“Yes” when it is the product asked for, at the item price on its page',
      '“Unclear” counts as not found',
      'by its page as it is now',
    ],
  },
];

/** The rule from the first of these words up to the second. */
const between = (rule: string, from: string, to: string) =>
  rule.slice(rule.indexOf(from), rule.indexOf(to)).trim();
const textOf = (cases: readonly Case[]) => cases.map((c) => c.rule).join(' ');

describe('the rule of a file', () => {
  it('says of a price and a headline what the cases here say, and nothing more', () => {
    expect(between(REVIEW_RULE, 'priceCorrect,', 'Which listings')).toBe(textOf(PRICE_6));
    expect(between(REVIEW_RULE, 'headlineRight:', 'A gate is')).toBe(textOf(HEADLINE_6));
    expect(between(RULE_5, 'priceCorrect,', 'An unclear price')).toBe(textOf(PRICE_5));
    expect(RULE_5.slice(RULE_5.indexOf('headlineRight:'))).toBe(textOf(HEADLINE_5));
  });
});

describe('the words of the page for an answer', () => {
  const said = [
    ['a price, format 6', `${w.priceHint} ${judgedBy.six}`, PRICE_6],
    ['a first offer, format 6', `${w.headlineHint} ${judgedBy.six}`, HEADLINE_6],
    ['a price, format 5', `${w.priceHint} ${judgedBy.fivePrice}`, PRICE_5],
    ['a first offer, format 5', `${w.headlineHint} ${judgedBy.fiveHeadline}`, HEADLINE_5],
  ] as const;
  for (const [name, words, cases] of said) {
    it(`answer to every case of the rule: ${name}`, () => {
      for (const part of cases.flatMap((c) => c.page)) expect(words).toContain(part);
    });
  }

  it('name the formats as the eval does, and which one it writes', () => {
    expect(judgedBy.six).toMatch(
      new RegExp(`^Format ${REVIEW_VERSION}, which the eval writes now`),
    );
    for (const five of [judgedBy.fivePrice, judgedBy.fiveHeadline]) {
      expect(five).toMatch(new RegExp(`^Format ${UNREAD_VERSION}, `));
    }
  });

  it('send nobody to the page of today for a price of format 6, or of a format not known', () => {
    for (const words of [w.priceHint, w.headlineHint, judgedBy.six, judgedBy.unsure]) {
      expect(words).not.toMatch(/as it is now|“Unclear” when|changed since/);
    }
    expect(judgedBy.unsure).toContain('leave the question open');
    // By the button that goes on without an answer.
    expect(judgedBy.six).toContain(`go on with “${w.next}”`);
  });

  it('say how an unclear one counts', () => {
    for (const rule of [REVIEW_RULE, RULE_5]) {
      expect(rule).toContain('An unclear price and a relation of unknown count as not correct');
    }
    expect(w.unclearHint).toBe('counts as not correct');
    expect(w.relation.unknown.hint).toBe('counts as not the product');
  });
});
