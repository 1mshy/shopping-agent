// What the page says an answer means, held against the rule that a file carries (`review.rule`), for
// each format of it. The page shows these words only for a file with this very rule (the server
// compares its hash), and the file's own rule in place of them for any other.
//
// Each case is a piece of the rule, word for word, and all that the page says of it. The pieces make
// up the whole of the rule for that question, and the sentences the whole of the page's words, so a
// sentence more fails as one less does. When a rule is changed, this fails: read the page's words
// against the new one before changing the case.
import { describe, expect, it } from 'vitest';
import { RULE_5 } from '../../../../evals/search/test/rule-5.ts';
import { w } from './words.ts';

// Not imported by a literal: the types of the web know no Node, which the eval's code is written for.
const file = '../../../../evals/search/lib/review.ts';
const evalsReview = new URL(file, import.meta.url).href;
const { REVIEW_RULE } = (await import(evalsReview)) as { readonly REVIEW_RULE: string };

interface Case {
  readonly rule: string;
  readonly page: readonly string[];
}
/** Of a price and of a headline alike. */
const BY_THE_ANSWER = [
  '“No” when that answer shows that the figure is something else: another version, a struck-out price, a price per unit or a month.',
  'Where the answer was not kept or does not settle it, judge by the page as it is now: “Unclear” when the page has changed, is gone or cannot be read.',
];
const LEFT_OPEN =
  'Two cases are not ruled yet: the shop’s product data states this price and its visible page asked another one at that time; or nothing but product data was read. Then use “Leave it blank”, which asks for a note that says why. The file can only be downloaded as unfinished after that. Leave nothing else blank: one blank can keep the eval from giving any figure for how many prices are right, or for how many best offers were found.';

const PRICE_6: readonly Case[] = [
  {
    rule: 'priceCorrect, for every price of every listing: yes when the price is the page item price for the variant shown, in the currency the store bills in, as the store stated it when it was read. Judge that by read, what the store answered then: yes when it shows this price for this variant, although the page says another today;',
    page: [
      '“Yes” when it is the item price for the version shown, in the currency the shop bills in, as the shop stated it when the price was read. Judge that by what the shop answered then, which stands above, also when its page says another price today.',
    ],
  },
  {
    rule: 'no when it shows that the figure is something else (another variant, a struck-out price, a price per unit or a month). Where read was not kept or does not settle it, judge by the page of today: unclear when the page has changed, is gone or cannot be read.',
    page: BY_THE_ANSWER,
  },
  {
    // What is beside the pieces says this: `w.read`, below.
    rule: 'read shows the text around the place the price was read from (its priceFrom says how sure that is), where the store stated the currency, what a buyer saw of the page around this figure, and other prices a buyer saw; inVisibleText says whether the visible text held this price at all.',
    page: [],
  },
  {
    rule: 'OPEN, for the owner of the project to rule, and until then leave the label blank with a note: what to answer when the product data states this price and the visible page asked another price at the time; and whether a yes may be given where nothing but product data was read (inVisibleText null).',
    page: [LEFT_OPEN],
  },
];
const HEADLINE_6: readonly Case[] = [
  {
    rule: 'headlineRight: yes when the headline is the product (as relation: exact) at its page price, judged by its read as above; an unclear headline counts as not found.',
    page: [
      'The run put this offer first. “Yes” when it is the product asked for, judged as at a listing, at its item price as the shop stated it when the price was read. Judge that by what the shop answered then, which stands above, also when its page says another price today. “Unclear” counts as not found.',
      ...BY_THE_ANSWER,
      LEFT_OPEN,
    ],
  },
];
const PRICE_5: readonly Case[] = [
  {
    rule: 'priceCorrect, for each of its offers: yes when the price is the page item price for the variant shown, in the currency the store bills in; unclear when the page has changed, is gone or cannot be read.',
    page: [
      '“Yes” when it is the item price for the version shown, in the currency the shop bills in, by the page as it is now.',
      '“Unclear” when the page has changed since, is gone or cannot be read.',
    ],
  },
];
const HEADLINE_5: readonly Case[] = [
  {
    rule: 'headlineRight: yes when the headline is the product (as relation: exact) at its page price; an unclear headline counts as not found.',
    page: [
      'The run put this offer first. “Yes” when it is the product asked for, judged as at a listing, at the item price on its page as it is now. “Unclear” counts as not found.',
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
    expect(between(RULE_5, 'headlineRight:', 'A gate is')).toBe(textOf(HEADLINE_5));
  });
});

describe('the words of the page for an answer', () => {
  it('are of one format each, and say every case of its rule and nothing else', () => {
    const page = (cases: readonly Case[]) => cases.flatMap((c) => c.page);
    expect(w.priceRule).toEqual({ 5: page(PRICE_5), 6: page(PRICE_6) });
    expect(w.headlineRule).toEqual({ 5: page(HEADLINE_5), 6: page(HEADLINE_6) });
  });

  it('name the button that leaves a price blank', () => {
    for (const said of [LEFT_OPEN, w.readFrom.leaveData, w.readFrom.leaveUnreadable]) {
      expect(said).toContain(`“${w.leaveBlank.name}”`);
    }
  });

  it('say how an unclear one counts', () => {
    for (const rule of [REVIEW_RULE, RULE_5]) {
      expect(rule).toContain('An unclear price and a relation of unknown count as not correct');
    }
    expect(w.unclearHint).toBe('counts as not correct');
    expect(w.relation.unknown.hint).toBe('counts as not the product');
  });
});
