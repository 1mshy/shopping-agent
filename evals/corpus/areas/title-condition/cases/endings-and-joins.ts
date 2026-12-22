// The cases of the ruling's last adjustment (P2-C1, PR 92): German endings, a word joined to the
// next, the prefixes un and re, non-working, keine, "be used", and spellings of what was asked.
import type { TitleConditionCase } from '../contract.ts';

export const adjustedCases: readonly TitleConditionCase[] = [
  {
    id: 'ending-generalueberholtes',
    title: 'Generalüberholtes iPhone 13',
    expected: 'refurbished',
  },
  {
    id: 'ending-gebrauchte',
    title: 'Gebrauchte Sony WH-1000XM5',
    expected: 'used',
  },
  {
    id: 'ending-defekter',
    title: 'Defekter Laptop ThinkPad T14',
    expected: 'for_parts',
  },
  {
    id: 'compound-gebrauchtwagen',
    title: 'Gebrauchtwagen Modellauto',
    expected: null,
  },
  {
    id: 'joined-used-like-new',
    title: 'Kindle Paperwhite Used-Like New',
    expected: 'used',
  },
  {
    id: 'joined-refurbished-grade-a',
    title: 'iPhone 13 Refurbished-Grade A',
    expected: 'refurbished',
  },
  {
    id: 'prefix-re-used',
    title: 'Re-used Plastic Bottle',
    expected: null,
  },
  {
    id: 'xps-non-working',
    title: 'Dell XPS 13 Non-Working',
    expected: 'for_parts',
  },
  {
    id: 'non-refurbished',
    title: 'Non-refurbished Dell XPS 13',
    expected: null,
  },
  {
    id: 'keine-b-ware',
    title: 'Sony WH-1000XM5 Neu, keine B-Ware',
    expected: null,
  },
  {
    id: 'heater-can-be-used',
    title: 'Patio Heater Can Be Used Indoors',
    expected: null,
  },
  {
    id: 'asked-in-another-spelling',
    title: 'Dyson V8 Openbox',
    asked: 'open box dyson v8',
    expected: 'open_box',
  },
  {
    id: 'asked-with-a-negation',
    title: 'Refurbished iPhone 13',
    asked: 'not refurbished iphone 13',
    expected: 'refurbished',
  },
  {
    id: 'over-reading-used-indoors-only',
    title: 'Patio Heater Used Indoors Only',
    expected: 'used',
    shopper: { answer: null, why: '"used" is the verb, and nothing before it says so' },
  },
  {
    id: 'miss-has-been-used-twice',
    title: 'Sony WH-1000XM5, has been used twice',
    expected: null,
    shopper: { answer: 'used', why: '"been" before "used" is read as the verb' },
  },
];
