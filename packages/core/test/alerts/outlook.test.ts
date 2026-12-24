// Whether an alert can come of a watch at all, and if not why (P2-V1-f4): the table of cases, and
// that the answer is the evaluators' own.
import type { ListingAlerts, MinorUnitCurrency, Money } from '@agentic-dasher/shared';
import { describe, expect, it } from 'vitest';
import {
  listingOutlook,
  type OutlookRules,
  rulesOutlook,
  type WatchOutlookInput,
  watchOutlook,
} from '../../src/alerts/outlook.ts';

const money = (amountMinor: number, currency: MinorUnitCurrency): Money => ({
  amountMinor,
  currency,
});
const SINCE = '2026-11-17T08:00:00.000Z';
/** The default rules: a 5% drop and nothing else, on a watch in US dollars. */
function rules(more: Partial<OutlookRules> = {}): OutlookRules {
  return {
    currency: 'USD',
    targetPrice: null,
    dropBasisPoints: 500,
    userReference: null,
    restockAsked: false,
    restockOnSince: null,
    ...more,
  };
}
const CAN = { can: true };
const NOT_YET = { can: null, reason: 'no_price_yet' };
const TARGET = { can: false, reason: 'target_currency', target: 'CAD', watch: 'USD' };
const OTHER = { can: false, reason: 'other_currency', watch: 'USD', read: 'CAD' };
const onlyTarget = (target: Money, more: Partial<OutlookRules> = {}) =>
  rules({ targetPrice: target, dropBasisPoints: null, ...more });
const restockOnly = rules({ dropBasisPoints: null, restockAsked: true, restockOnSince: SINCE });

describe('a listing, by the rules and the currency its newest price was read in', () => {
  it.each<[string, OutlookRules, MinorUnitCurrency | null, unknown]>([
    ['the default drop, read in the watch’s currency', rules(), 'USD', CAN],
    ['the default drop, read in another', rules(), 'CAD', OTHER],
    ['a target in the watch’s currency', onlyTarget(money(6_000, 'USD')), 'USD', CAN],
    ['the least target there is', onlyTarget(money(1, 'USD')), 'USD', CAN],
    ['a target in another (A, B, C1, D)', onlyTarget(money(6_000, 'CAD')), 'USD', TARGET],
    ['such a target beside a drop', rules({ targetPrice: money(6_000, 'CAD') }), 'USD', CAN],
    [
      'such a target beside restock',
      { ...restockOnly, targetPrice: money(6_000, 'CAD') },
      'USD',
      CAN,
    ],
    ['restock alone', restockOnly, 'USD', CAN],
    ['restock alone, read in another currency', restockOnly, 'CAD', OTHER],
    [
      'every rule on, read in another currency (E)',
      { ...restockOnly, targetPrice: money(6_000, 'USD'), dropBasisPoints: 500 },
      'CAD',
      OTHER,
    ],
    [
      'a target only a CAD price could meet, now read in CAD: no read of any currency helps',
      onlyTarget(money(6_000, 'CAD')),
      'CAD',
      TARGET,
    ],
    [
      'restock asked for and not on (G)',
      { ...restockOnly, restockOnSince: null },
      'USD',
      { can: false, reason: 'restock_not_on' },
    ],
    ['restock not on beside a drop', rules({ restockAsked: true }), 'USD', CAN],
    [
      'a target of nothing',
      onlyTarget(money(0, 'USD')),
      'USD',
      { can: false, reason: 'out_of_reach' },
    ],
    ['no rule', rules({ dropBasisPoints: null }), 'USD', { can: false, reason: 'out_of_reach' }],
    [
      'a reference far below the price (D4)',
      rules({ userReference: money(100, 'USD') }),
      'USD',
      CAN,
    ],
    [
      'a reference nothing can be below',
      rules({ userReference: money(1, 'USD') }),
      'USD',
      { can: false, reason: 'out_of_reach' },
    ],
    ['the greatest drop there is', rules({ dropBasisPoints: 9_999 }), 'USD', CAN],
    ['no price read', rules(), null, NOT_YET],
    ['no price read, no currency', rules({ currency: null }), null, NOT_YET],
    [
      'no currency yet, a target in the currency a read may bring',
      onlyTarget(money(6_000, 'CAD'), { currency: null }),
      null,
      NOT_YET,
    ],
    [
      'read for another watch, this one with no currency yet',
      rules({ currency: null }),
      'CAD',
      NOT_YET,
    ],
    ['certain already: no price read', onlyTarget(money(6_000, 'CAD')), null, TARGET],
    [
      'certain already: nothing read, no currency, restock not on',
      { ...restockOnly, restockOnSince: null, currency: null },
      null,
      { can: false, reason: 'restock_not_on' },
    ],
    [
      'certain already: nothing read, a target of nothing',
      onlyTarget(money(0, 'CAD'), { currency: null }),
      null,
      { can: false, reason: 'out_of_reach' },
    ],
  ])('%s', (_name, given, read, expected) => {
    expect(listingOutlook(given, read)).toEqual(expected);
  });

  it('knows no more of the rules than whether they are the watch’s own', () => {
    expect(rulesOutlook(rules())).toEqual(CAN);
    expect(rulesOutlook(onlyTarget(money(6_000, 'CAD')))).toEqual(TARGET);
  });
});

describe('a watch, by its rules and what is so of each listing it follows', () => {
  const can: ListingAlerts = { can: true };
  const notYet: ListingAlerts = { can: null, reason: 'no_price_yet' };
  const gone: ListingAlerts = { can: false, reason: 'gone' };
  const inCad: ListingAlerts = {
    can: false,
    reason: 'other_currency',
    watch: 'USD',
    read: 'CAD',
  };
  const inGbp: ListingAlerts = { ...inCad, read: 'GBP' };
  const used: ListingAlerts = { can: false, reason: 'condition', says: 'used' };
  const dead = onlyTarget(money(6_000, 'CAD'));
  const input = (listings: readonly ListingAlerts[], more: Partial<WatchOutlookInput> = {}) => ({
    ...{ rules: rules(), status: 'active' as const, looking: false },
    ...more,
    listings,
  });
  it.each<[string, WatchOutlookInput, unknown]>([
    ['its one listing can', input([can]), CAN],
    ['one of two can (F1)', input([inCad, can]), CAN],
    ['one can, one is not known', input([notYet, can]), CAN],
    ['one cannot, one is not known', input([inCad, notYet]), NOT_YET],
    ['its one listing cannot', input([inCad]), OTHER],
    ['two cannot, for one reason', input([inCad, inCad]), OTHER],
    ['two cannot, held for the condition', input([used, used]), used],
    [
      'two cannot, each for its own (F3)',
      input([gone, inCad]),
      { can: false, reason: 'each_listing' },
    ],
    ['two in two other currencies', input([inCad, inGbp]), { can: false, reason: 'each_listing' }],
    ['the rules cannot, whatever the listings', input([gone], { rules: dead }), TARGET],
    ['the rules cannot, nothing followed', input([], { rules: dead }), TARGET],
    ['nothing followed', input([]), { can: false, reason: 'nothing_followed' }],
    ['nothing followed, a lookup waiting', input([], { looking: true }), NOT_YET],
    ['paused', input([can], { status: 'paused' }), { can: false, reason: 'paused' }],
    [
      'paused, nothing read',
      input([notYet], { status: 'paused' }),
      { can: false, reason: 'paused' },
    ],
    // Nothing is read for a paused watch, so what a read would end does not end by itself.
    ...[inCad, gone, used].map((l): [string, WatchOutlookInput, unknown] => [
      `paused, its listing ${l.can === false ? l.reason : ''}`,
      input([l], { status: 'paused' }),
      { can: false, reason: 'paused' },
    ]),
    [
      'paused, each listing for its own',
      input([gone, inCad], { status: 'paused' }),
      { can: false, reason: 'paused' },
    ],
    ['paused, nothing followed', input([], { status: 'paused' }), { can: false, reason: 'paused' }],
    ['paused with rules that cannot', input([can], { status: 'paused', rules: dead }), TARGET],
    ['archived', input([can], { status: 'archived' }), { can: false, reason: 'archived' }],
    [
      'archived, whatever else is so',
      input([inCad], { status: 'archived', rules: dead }),
      { can: false, reason: 'archived' },
    ],
  ])('%s', (_name, given, expected) => {
    expect(watchOutlook(given)).toEqual(expected);
  });
});
