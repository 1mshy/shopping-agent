// What the page, the list and a listing's card say when no alert can come (P2-V1-f4): every reason
// has words, none claims more than what it rests on, and what is healthy or not known is not marked.
import type {
  ListingAlerts,
  WatchAlerts,
  WatchListingView,
  WatchView,
} from '@agentic-dasher/shared';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { WatchCard } from './Watches.tsx';
import { noAlertHere, noAlertMark, watchAlertsText } from './watch-alerts.ts';

type No = Extract<WatchAlerts, { can: false }>;
/** One of every reason: one left out does not compile. */
const EVERY: { readonly [R in No['reason']]: Extract<No, { reason: R }> | No } = {
  marked_wrong: { can: false, reason: 'marked_wrong' },
  unconfirmed: { can: false, reason: 'unconfirmed' },
  gone: { can: false, reason: 'gone' },
  store_blocked: { can: false, reason: 'store_blocked' },
  other_product: { can: false, reason: 'other_product' },
  condition: { can: false, reason: 'condition', says: 'used' },
  target_currency: { can: false, reason: 'target_currency', target: 'CAD', watch: 'USD' },
  restock_not_on: { can: false, reason: 'restock_not_on' },
  out_of_reach: { can: false, reason: 'out_of_reach' },
  other_currency: { can: false, reason: 'other_currency', watch: 'USD', read: 'CAD' },
  archived: { can: false, reason: 'archived' },
  paused: { can: false, reason: 'paused' },
  nothing_followed: { can: false, reason: 'nothing_followed' },
  each_listing: { can: false, reason: 'each_listing' },
};
const CAN: WatchAlerts = { can: true };
const NOT_YET: WatchAlerts = { can: null, reason: 'no_price_yet' };
/** What the person did themself, and sees by the watch's own state. */
const OWN_STATE = ['archived', 'paused'];

const LINK = 'https://shop.example.com/products/widget';
const listing = (over: Partial<WatchListingView> = {}) =>
  ({
    ...{ role: 'tracked', url: LINK, variant: null, currency: 'CAD' },
    ...{ alerts: EVERY.other_currency, ...over },
  }) as WatchListingView;
const watch = (alerts: WatchAlerts, over: Partial<WatchView> = {}) => ({
  ...{ alerts, status: 'active' as const, kind: 'product' as const, input: LINK },
  ...{ counts: { tracked: 1, candidate: 0, excluded: 0 }, ...over },
});
const page = (alerts: WatchAlerts, listings = [listing()], over: Partial<WatchView> = {}) =>
  watchAlertsText(watch(alerts, over), listings);

describe('every reason that no alert can come', () => {
  it.each(Object.entries(EVERY))(
    '%s: is said in words, with what it rests on',
    (reason, alerts) => {
      const said = page(alerts);
      const mark = noAlertMark(alerts);
      expect(said?.kind).toBe(OWN_STATE.includes(reason) ? 'muted' : 'warn');
      expect(mark === null).toBe(OWN_STATE.includes(reason));
      for (const text of [said?.text as string, mark ?? 'no alert while']) {
        expect(text).not.toMatch(/\b[a-z]+_[a-z_]+\b/);
        expect(text).not.toMatch(/undefined|null|never alert|cannot alert/i);
        // What it rests on is in the same breath: while it is so, or as last read.
        expect(text).toMatch(/\bwhile\b|\bas last read\b|\buntil\b/i);
      }
    },
  );
  it('a watch that can is not spoken of; one not known is, and is not marked', () => {
    expect([page(CAN), noAlertMark(CAN)]).toEqual([null, null]);
    expect(page(NOT_YET)?.kind).toBe('muted');
    // True whether or not a price stands beside it: another watch may have had one read.
    expect(page(NOT_YET)?.text).toBe(
      'It is not known yet whether an alert can come from this watch: that depends on the next price read.',
    );
    expect(noAlertMark(NOT_YET)).toBeNull();
  });
  it.each(['target_currency', 'restock_not_on', 'out_of_reach'] as const)(
    'a paused watch whose rules cannot (%s): what to mend, and that it is paused',
    (reason) => {
      const said = page(EVERY[reason], [listing()], { status: 'paused' });
      expect(said?.kind).toBe('warn');
      expect(said?.text).toBe(`${page(EVERY[reason])?.text} ${page(EVERY.paused)?.text}`);
      expect(said?.text).toContain('until you resume it');
    },
  );
  it('paused and archived speak of this watch: another may have the same listing read', () => {
    expect(page(EVERY.paused)?.text).toBe(
      'This watch is paused: it checks nothing and sends no alert until you resume it.',
    );
    expect(page(EVERY.archived)?.text).toBe(
      'While this watch is archived, it checks nothing and sends no alert.',
    );
  });
});

describe('what the person can do', () => {
  it('a target in another currency: what to type, and where', () => {
    expect(page(EVERY.target_currency)?.text).toBe(
      'No alert can come from this watch while its only rule is a target in CAD: it compares only prices in USD. Under Rules, empty the target, type it in USD and save, or set a drop.',
    );
  });
  it('prices read in another currency end by themselves; adding the product again is only an offer', () => {
    const said = page(EVERY.other_currency)?.text;
    expect(said).toBe(
      'As last read, no alert can come from this watch: the newest price was read in CAD, and it compares only prices in USD. It compares again by itself once a price in USD is read. If the shop stays with CAD, you can archive this watch and add its link again: the new watch takes its currency from what is read then.',
    );
  });
  it('a shop that turned from the watch’s currency: added again too soon, the old one is taken again', () => {
    const said = page(EVERY.other_currency, [listing({ currency: 'USD' })])?.text;
    expect(said).toContain('once a price in USD is read.');
    expect(said).toContain('more than 30 days after the last price in USD');
    expect(said).not.toContain('takes its currency from what is read then');
  });
  it('a listing first priced in a third currency: that one is waited out', () => {
    const said = page(EVERY.other_currency, [listing({ currency: 'GBP' })])?.text;
    expect(said).toContain('more than 30 days after the last price in GBP');
    expect(said).toContain('could compare only GBP');
  });
  it.each<[string, Partial<WatchListingView>, Partial<WatchView>]>([
    [
      'a version the person chose',
      { variant: { label: 'White', chosenBy: 'person', choices: [], seenAt: null } },
      {},
    ],
    ['another page', { url: 'https://shop.example.com/products/widget-2' }, {}],
    ['a watch made from a name', {}, { kind: 'query', input: 'Widget' }],
  ])('%s: adding the watch again would not follow it, so it is not offered', (_name, l, w) => {
    const said = page(EVERY.other_currency, [listing(l)], w)?.text;
    expect(said).not.toMatch(/archive|again more/);
    expect(said).toMatch(
      /once a price in USD is read\. Until then, an alert can come only from another listing followed here with prices in USD\.$/,
    );
    expect(page(EVERY.each_listing, [listing(l)], w)?.text).not.toContain('archive');
  });
  it('a version the link or the first read named is the link’s own', () => {
    for (const chosenBy of ['link', 'default'] as const) {
      const variant = { label: 'Black', chosenBy, choices: [], seenAt: null };
      expect(page(EVERY.other_currency, [listing({ variant })])?.text).toContain('add its link');
    }
  });
  it('a listing no longer followed has no part in it', () => {
    const past = listing({ role: 'excluded', currency: 'USD', alerts: null });
    expect(page(EVERY.other_currency, [past, listing()])?.text).toContain(
      'takes its currency from what is read then',
    );
  });
  it('each listing for its own reason: a new watch is offered only where the currency is one', () => {
    const gone = listing({ alerts: EVERY.gone as ListingAlerts });
    const blocked = listing({ alerts: EVERY.store_blocked as ListingAlerts });
    const offer = 'archive this watch and add its link again';
    expect(page(EVERY.each_listing, [gone, listing()])?.text).toContain(offer);
    expect(page(EVERY.each_listing, [gone, blocked])?.text).not.toContain(offer);
    expect(page(EVERY.each_listing, [gone, blocked])?.text).toContain('Each one below says why');
  });
  it('nothing followed: a suggestion where there is one, else a link', () => {
    const none = EVERY.nothing_followed;
    const counts = { tracked: 0, candidate: 2, excluded: 0 };
    expect(watchAlertsText(watch(none, { counts }), [])?.text).toContain('“Follow”');
    expect(watchAlertsText(watch(none), [])?.text).toContain('Paste a link');
  });
});

describe('a drop that is found and not told', () => {
  const cad = (amountMinor: number) => ({ amountMinor, currency: 'CAD' as const });
  const changed = (condition: WatchListingView['condition']) =>
    listing({
      ...{ alerts: { can: true }, storeHost: 'shop.example.com', condition },
      dropNotTold: { price: cad(20_000), from: cad(30_000) },
    });
  it('stands at the top of the page, with the prices, why, and what to do', () => {
    const other = listing({ alerts: { can: true }, dropNotTold: null });
    expect(page(CAN, [other, changed('refurbished')])).toEqual({
      kind: 'warn',
      text: 'The newest price at shop.example.com, CA$200.00, is a drop from its usual recent price, CA$300.00, but no alert comes of it: the page last said refurbished, and no earlier price it is compared with was higher while the page said so. An alert can come if a price falls further. To be told at a price of your choice, set a target under Rules.',
    });
  });
  it('of several listings, what would be told is said once, after them all', () => {
    const text = page(CAN, [changed('refurbished'), changed('new')])?.text ?? '';
    expect(text.match(/The newest price at/g)).toHaveLength(2);
    expect(text.match(/An alert can come/g)).toHaveLength(1);
    expect(text).toMatch(/while the page said so\. An alert can come .* under Rules\.$/);
  });
  it.each([
    ['new', 'new'],
    ['open_box', 'open box'],
    ['used_good', 'used'],
    ['for_parts', 'for parts or repair'],
  ] as const)('says %s in words', (condition, words) => {
    expect(page(CAN, [changed(condition)])?.text).toContain(`the page last said ${words}, and`);
  });
  it('is not said where no alert can come: that reason stands', () => {
    expect(page(EVERY.paused, [changed('new')])?.text).toBe(page(EVERY.paused)?.text);
  });
});

describe('a listing’s own card', () => {
  it('says what nothing else on the card says', () => {
    const own = (reason: No['reason']) =>
      noAlertHere(listing({ alerts: EVERY[reason] as ListingAlerts }), watch(CAN));
    expect(own('other_currency')).toBe(
      'The newest price here was read in CAD, and this watch compares only prices in USD: no alert comes from this listing until a price in USD is read.',
    );
    expect(own('unconfirmed')).toContain('“Stop following”');
    expect(own('marked_wrong')).toContain('“Stop following”');
    // The gone line, the store's badge, the other product's line and the condition's sentence stand
    // there already, and the rules are the watch's.
    const elsewhere = ['gone', 'store_blocked', 'other_product', 'condition'] as const;
    for (const r of [...elsewhere, 'target_currency'] as const) expect(own(r)).toBeNull();
    expect(noAlertHere(listing({ alerts: CAN }), watch(CAN))).toBeNull();
    expect(noAlertHere(listing({ alerts: null }), watch(CAN))).toBeNull();
  });
  it.each(['paused', 'archived'] as const)('says nothing on a watch that is %s', (status) => {
    // Nothing is read for it, and an archived one's buttons cannot be pressed.
    for (const reason of ['other_currency', 'unconfirmed', 'marked_wrong'] as const) {
      const l = listing({ alerts: EVERY[reason] as ListingAlerts });
      expect(noAlertHere(l, watch(EVERY[status], { status }))).toBeNull();
      expect(noAlertHere(l, watch(EVERY.target_currency, { status }))).toBeNull();
    }
  });
  it('does not say again what the top of the page says of the whole watch', () => {
    expect(noAlertHere(listing(), watch(EVERY.other_currency))).toBeNull();
    expect(noAlertHere(listing(), watch(EVERY.each_listing))).not.toBeNull();
  });
});

describe('the list of watches', () => {
  const shown = (alerts: WatchAlerts, noShopReadable = false) =>
    renderToStaticMarkup(
      <WatchCard
        watch={
          {
            ...{ id: 1, kind: 'query', input: 'Widget', status: 'active', lookup: null, alerts },
            ...{ reference: null, counts: { tracked: 1, candidate: 0, excluded: 0 } },
            lastAlerts: { price_drop: null, restock: null },
            noShopReadable,
          } as unknown as WatchView
        }
        onOpen={() => {}}
      />,
    );
  it('marks a watch no alert can come from, with why, and no other', () => {
    expect(shown(EVERY.other_currency)).toContain(
      '<span class="badge warn">no alert while prices are read in CAD: it compares only USD</span>',
    );
    expect(shown(EVERY.target_currency)).toContain(
      'no alert while its only rule is a target in CAD: it compares only USD',
    );
    for (const alerts of [CAN, NOT_YET, EVERY.paused, EVERY.archived]) {
      expect(shown(alerts)).not.toContain('no alert');
    }
  });
  it('says beside "active" that no shop can be read, where that is so', () => {
    expect(shown(CAN, true)).toContain(
      '<span class="badge warn">no shop can be read for a price at the moment</span>',
    );
    expect(shown(CAN)).not.toContain('can be read');
  });
});
