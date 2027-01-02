// The listing card's view model (S§5.12 Watches), on the states the UI check of 2026-12-01 rendered
// (lab/out/ui-check-20261201/notes.md).
import {
  type HistoryPoint,
  READ_FAILURE_CAUSES,
  type ReadFailureCause,
  type WatchListingView,
  type WatchView,
} from '@agentic-dasher/shared';
import { describe, expect, it } from 'vitest';
import {
  ageText,
  atTargetText,
  availabilityText,
  chartGutter,
  checkNowText,
  checkUnderWay,
  endedText,
  goneRunText,
  heldText,
  historyLine,
  listingHeading,
  lowestShown,
  otherCurrencyText,
  priceShown,
  productOffer,
  refusedText,
  showsCondition,
  sortListings,
  takenText,
  trustPoints,
  verdictRefusalText,
  versionAdvice,
} from './listing-view.ts';
import { t } from './strings.ts';

const time = (iso: string) => `[${iso.slice(0, 10)}]`;
const NOW = Date.parse('2026-12-01T22:45:00.000Z');

const base: WatchListingView = {
  listingId: 5,
  role: 'tracked',
  addedBy: 'user',
  url: 'https://shop.example.ca/products/pi4',
  title: 'Raspberry Pi 4 8GB',
  storeHost: 'shop.example.ca',
  trustTier: 'unverified',
  trustReasons: [],
  condition: 'new',
  conditionUnknown: false,
  alerts: { can: true },
  dropNotTold: null,
  currency: 'CAD',
  price: {
    effective: { amountMinor: 11_995, currency: 'CAD' },
    sticker: { amountMinor: 11_995, currency: 'CAD' },
    observedAt: '2026-11-30T15:47:57.954Z',
    observationId: 19,
  },
  freshness: 'current',
  otherCurrencyRead: null,
  availability: 'in',
  availabilityAt: '2026-11-30T15:47:57.954Z',
  lastObservedAt: '2026-11-30T15:47:57.954Z',
  lastReadAt: '2026-11-30T15:47:57.954Z',
  consecutiveErrors: 0,
  lastError: null,
  nextCheckAt: null,
  variant: null,
  gone: null,
  goneRun: null,
  blocked: false,
  product: null,
};

describe('a CAD listing whose newest read was in USD (H1)', () => {
  const usd: WatchListingView = {
    ...base,
    freshness: 'stale',
    otherCurrencyRead: {
      effective: { amountMinor: 8_995, currency: 'USD' },
      sticker: { amountMinor: 8_995, currency: 'USD' },
      observedAt: '2026-12-02T03:45:57.954Z',
      observationId: 23,
    },
  };

  it('shows the CAD price as the last one read, and says the USD read is not compared', () => {
    const shown = priceShown(usd, time);
    expect(shown).toMatchObject({ kind: 'stale', note: 'last price read, on [2026-11-30]' });
    expect(shown.kind !== 'none' && shown.read.effective?.currency).toBe('CAD');
    expect(otherCurrencyText(usd, time)).toBe(
      "The newest read, on [2026-12-02], gave this product in another currency, USD: US$89.95. It is not compared with this listing's prices, which are in CAD. The CAD price shown is the last one read in CAD.",
    );
  });

  it('says so when no CAD price was ever read, naming CAD beside the price too (review item 3)', () => {
    const usdOnly: WatchListingView = { ...usd, price: null, freshness: 'none' };
    expect(otherCurrencyText(usdOnly, time)).toContain('No price in CAD has been read yet.');
    expect(priceShown(usdOnly, time)).toEqual({ kind: 'none', note: 'no CAD price read yet' });
    // With nothing in another currency either, the plain words stand.
    expect(priceShown({ ...base, price: null, freshness: 'none' }, time)).toEqual({
      kind: 'none',
      note: 'no price read yet',
    });
  });

  it('says nothing when the newest read is in the listing’s currency', () => {
    expect(otherCurrencyText(base, time)).toBeNull();
    expect(priceShown(base, time)).toMatchObject({
      kind: 'current',
      note: 'current, read [2026-11-30]',
    });
  });
});

describe('a read that something else than the product answered (P2-S14)', () => {
  const NEW = ['other_id_here', 'other_id_elsewhere', 'not_a_product_page'] as const;
  const said = (lastError: string | null, over: Partial<WatchListingView> = {}) =>
    refusedText(
      { ...base, ...over, lastError: lastError as ReadFailureCause | null },
      { status: 'active' },
    );

  it('says what was found, that no alert comes of it, and where the person can look', () => {
    for (const cause of NEW) {
      expect(said(cause), cause).toContain(
        'No alert comes from this listing while this lasts. Open the link',
      );
    }
    // The app cannot tell another product from the person's own made again, and says so.
    for (const cause of ['other_id_here', 'other_id_elsewhere'] as const) {
      expect(said(cause), cause).toMatch(
        /Either .+ or .+ made this one again.*: this app cannot tell which\./,
      );
    }
    expect(said('other_id_here')).toContain('or it answers with another version of it');
    expect(said('not_a_product_page')).toContain('looks like the store’s home page or a list');
  });

  it('advises only what was tried and helps: the address of the page that opens, where there is one', () => {
    expect(said('other_id_elsewhere')).toContain(
      'press “Follow” on that address if it is suggested on this page, or paste it on the Watches page',
    );
    expect(said('not_a_product_page')).toContain(
      'paste the address of that page on the Watches page',
    );
    expect(said('other_id_here')).not.toMatch(/paste/i);
    expect(said('other_id_here')).not.toMatch(/button/i);
    for (const cause of NEW)
      expect(said(cause), cause).not.toMatch(/archive|same link|stop following|_pos/i);
  });

  it('says nothing for any other failure, a good read, or a code it does not know', () => {
    const others = READ_FAILURE_CAUSES.filter((c) => !(NEW as readonly string[]).includes(c));
    expect(others).toHaveLength(13);
    for (const cause of [...others, null, 'brand_new_code', 'toString']) {
      expect(said(cause), String(cause)).toBeNull();
    }
  });

  it('says nothing of a listing not followed, or on a watch that is paused or archived', () => {
    for (const role of ['candidate', 'excluded'] as const) {
      expect(said('other_id_here', { role })).toBeNull();
    }
    for (const status of ['paused', 'archived'] as const) {
      expect(refusedText({ ...base, lastError: 'other_id_here' }, { status })).toBeNull();
    }
  });
});

describe('what helps where no version was surely the one followed (P2-W7)', () => {
  const AT = '2026-12-01T09:00:00.000Z';
  const EARLIER = '2026-11-30T09:00:00.000Z';
  const choices = [{ key: 'sku:M', label: 'M' }];
  const variant = { label: null, chosenBy: 'link', choices, seenAt: AT } as const;
  const said = (over: Partial<WatchListingView> = {}, status: WatchView['status'] = 'active') =>
    versionAdvice(
      { ...base, lastError: 'variant_not_found', lastReadAt: AT, variant, ...over },
      { status },
    );

  it('is to choose on the card where the last read saw what it offers, else at the link', () => {
    expect(said()).toBe(t.versionAdvice.choose);
    // Seen by an earlier read: the last one found the version followed gone, and what else is there
    // is not known.
    expect(said({ variant: { ...variant, seenAt: EARLIER } })).toBe(t.versionAdvice.open);
    expect(said({ variant: { ...variant, choices: [] } })).toBe(t.versionAdvice.open);
    expect(said({ variant: null })).toBe(t.versionAdvice.open);
  });

  it('is not given where nobody follows the listing, or nothing is read', () => {
    for (const v of [variant, null]) {
      for (const role of ['candidate', 'excluded'] as const) {
        expect(said({ role, variant: v }), role).toBeNull();
      }
      for (const status of ['paused', 'archived'] as const) {
        expect(said({ variant: v }, status), status).toBeNull();
      }
    }
  });

  it('is not given for any other failure or a good read', () => {
    for (const cause of READ_FAILURE_CAUSES) {
      if (cause !== 'variant_not_found') expect(said({ lastError: cause }), cause).toBeNull();
    }
    expect(said({ lastError: null })).toBeNull();
  });
});

describe('"This is still my product" (P2-S18)', () => {
  const active = { status: 'active' } as const;
  const refused = { now: '900', refused: '700', taken: null, ended: null };
  const offered = (over: Partial<WatchListingView> = {}, watch: { status: string } = active) =>
    productOffer(
      { ...base, lastError: 'other_id_here', product: refused, ...over },
      watch as typeof active,
    );

  it('is offered with the number the last read was refused for, in words for each of the two cases', () => {
    const here = offered();
    const elsewhere = offered({ lastError: 'other_id_elsewhere' });
    expect([here?.to, elsewhere?.to]).toEqual(['700', '700']);
    for (const hint of [here?.hint, elsewhere?.hint]) {
      expect(hint).toMatch(/^If it is your product/);
      expect(hint).toContain('for every watch that follows this listing');
      expect(hint).toContain('you can take it back here');
    }
    // At another address, following that one comes first (`refusedText`).
    expect(elsewhere?.hint).toContain('keep this listing with its price history');
  });

  it('is not offered for a page of no product, any other failure, a good read, or no number', () => {
    for (const cause of READ_FAILURE_CAUSES) {
      const its = cause === 'other_id_here' || cause === 'other_id_elsewhere';
      expect(offered({ lastError: cause }) !== null, cause).toBe(its);
    }
    expect(offered({ lastError: null })).toBeNull();
    expect(offered({ lastError: 'toString' as ReadFailureCause })).toBeNull();
    expect(offered({ product: null })).toBeNull();
    expect(offered({ product: { ...refused, refused: null } })).toBeNull();
  });

  it('is not offered on a watch that is paused or archived, nor for a listing not followed', () => {
    for (const status of ['paused', 'archived']) expect(offered({}, { status })).toBeNull();
    for (const role of ['candidate', 'excluded'] as const) expect(offered({ role })).toBeNull();
  });

  const taken = {
    now: '700',
    refused: null,
    taken: { at: '2026-12-01T10:00:00.000Z', before: '900' },
    ended: null,
  };
  const kept = (over: Partial<WatchListingView> = {}, watch: { status: string } = active) =>
    takenText({ ...base, product: taken, ...over }, watch as typeof active, time);

  it('stands on the card with its date once given, and how to take it back', () => {
    expect(kept()).toEqual({
      text: `Since [2026-12-01] the app takes another product number at this link as this product, because you said that it is still your product. This holds for every watch that follows this listing. ${t.product.takeBackHint}`,
      back: '900',
    });
    expect(kept({ product: refused })).toBeNull();
    expect(kept({ product: null })).toBeNull();
  });

  it('stands without a way back where nothing would be read', () => {
    for (const given of [
      kept({}, { status: 'paused' }),
      kept({}, { status: 'archived' }),
      kept({ role: 'excluded' }),
    ]) {
      expect(given?.back).toBeNull();
      expect(given?.text).toContain('Since [2026-12-01] the app');
      expect(given?.text).not.toContain('press');
    }
  });

  it('says when and why it ended by itself, and beside the offer how the next one would', () => {
    const ended = '2026-12-01T10:00:00.000Z';
    const said = (over: Partial<WatchListingView> = {}, watch: { status: string } = active) =>
      endedText(
        { ...base, product: { ...refused, refused: null, ended }, ...over },
        watch as typeof active,
        time,
      );
    const alone =
      'You said that what the store has here under another product number is still your product. On [2026-12-01] the store answered at this link with the product number this listing had before you said so, and that ended it: the app went back to that product, for every watch that follows this listing.';
    expect(said()).toBe(alone);
    const again = { product: { ...refused, ended } };
    for (const lastError of ['other_id_here', 'other_id_elsewhere'] as const) {
      expect(said({ ...again, lastError })).toBe(
        `${alone} You can say it again. It ends in the same way once the app reads the product at this link with the number this listing has now.`,
      );
    }
    // Where there is no button to say it with, nothing says that one can.
    expect(said({ ...again, lastError: 'wall' })).toBe(alone);
    expect(said({ ...again, lastError: 'other_id_here' }, { status: 'paused' })).toBe(alone);
    expect(said({ ...again, lastError: 'other_id_here', role: 'excluded' })).toBe(alone);
    expect(said({ product: refused })).toBeNull();
    expect(said({ product: null })).toBeNull();
  });

  it('says what helps where the version followed shows no price: its own link', () => {
    const variant = { label: 'S', chosenBy: 'default', choices: [], seenAt: null } as const;
    const said = (over: Partial<WatchListingView>) => kept(over)?.text ?? '';
    expect(said({ variant, lastError: 'no_price' })).toContain(t.product.versions);
    expect(said({ variant, lastError: null })).not.toContain(t.product.versions);
    expect(said({ variant, lastError: 'wall' })).not.toContain(t.product.versions);
    // P2-W3b: a page refused unread showed nothing of its versions.
    expect(said({ variant, lastError: 'too_much_work' })).not.toContain(t.product.versions);
    // P2-W7: `versionAdvice` says it, on the same card.
    expect(said({ variant, lastError: 'variant_not_found' })).not.toContain(t.product.versions);
    expect(said({ variant: null, lastError: 'no_price' })).not.toContain(t.product.versions);
  });

  it('never says in the app’s own name whether it is the same product, and promises no alert', () => {
    const { offer, taken: said, ended, ...rest } = t.product;
    const words = [...Object.values(offer), said('today'), ended('today'), ...Object.values(rest)];
    expect(words).toHaveLength(12);
    for (const text of words) {
      expect(text).not.toMatch(/\b(is|it is) (the same|another) product/i);
      expect(text).not.toMatch(/you will (get|be alerted)|alerts? (will|start)/i);
    }
    expect(t.product.took).toContain('Whether an alert comes depends on the prices');
    // A button's name says what it does without the words around it.
    expect(t.product.take).toBe('This is still my product: use its prices');
    expect(t.product.takeBack).toBe('This is not my product after all: stop using its prices');
  });
});

describe('the history line is in the listing’s own currency (H1)', () => {
  const point = (id: number, currency: string, effective: number | null): HistoryPoint => ({
    observationId: id,
    observedAt: `2026-11-2${id}T00:00:00.000Z`,
    currency,
    effective,
    sticker: effective,
    availability: 'in',
  });
  const points = [
    point(1, 'CAD', 11_995),
    point(2, 'CAD', 10_995),
    point(3, 'CAD', 11_995),
    point(4, 'USD', 8_995),
  ];

  it('draws the CAD reads and leaves the USD one out, counted', () => {
    const h = historyLine(points, 'CAD');
    expect(h.currency).toBe('CAD');
    expect(h.line.map((p) => p.observationId)).toEqual([1, 2, 3]);
    expect(h.otherCurrency).toBe(1);
    expect(h.latest?.observationId).toBe(3);
  });

  it('with no listing currency yet, the newest priced read’s currency is the line', () => {
    expect(historyLine(points, 'unknown').currency).toBe('USD');
    expect(historyLine([], 'unknown')).toMatchObject({
      currency: null,
      otherCurrency: 0,
      latest: null,
    });
  });

  it('a mixed_currency refusal shows the server’s sentence, never the code', () => {
    expect(
      verdictRefusalText({
        code: 'mixed_currency',
        detail: 'x',
        message: 'The newest price is in USD.',
      }),
    ).toEqual({ text: 'The newest price is in USD.', code: null });
    expect(verdictRefusalText({ code: 'mixed_currency', detail: 'x' }).text).not.toContain(
      'mixed_currency',
    );
    expect(verdictRefusalText({ code: 'something_new', detail: 'x' }).code).toBe('something_new');
  });
});

describe('a gone listing claims nothing as current (H2)', () => {
  const gone: WatchListingView = {
    ...base,
    freshness: 'stale',
    gone: { at: '2026-11-29T17:17:57.954Z', reason: 'not_found' },
    blocked: true,
    consecutiveErrors: 3,
    lastError: 'not_found',
  };

  it('its availability and price are past facts with their date', () => {
    expect(availabilityText(gone, time)).toEqual({
      text: 'In stock (as last read, on [2026-11-30])',
      code: null,
    });
    expect(priceShown(gone, time)).toMatchObject({
      kind: 'past',
      note: 'last price read, on [2026-11-30]',
    });
    // A followed listing's availability is simply what it is.
    expect(availabilityText(base, time).text).toBe('In stock');
  });

  it('a followed listing whose last reads failed dates its stock too (review item 1)', () => {
    const failing: WatchListingView = {
      ...base,
      freshness: 'stale',
      availabilityAt: '2026-11-10T12:00:00.000Z',
      lastReadAt: '2026-11-30T15:47:57.954Z',
      consecutiveErrors: 2,
      lastError: 'network_error',
    };
    expect(availabilityText(failing, time)).toEqual({
      text: 'In stock (as last read, on [2026-11-10])',
      code: null,
    });
    // A latest read with no price (stale price) still told the stock now: no date then.
    const noPrice: WatchListingView = {
      ...base,
      freshness: 'stale',
      availabilityAt: base.lastReadAt,
    };
    expect(availabilityText(noPrice, time).text).toBe('In stock');
  });

  it('a listing no longer followed is described the same way', () => {
    expect(priceShown({ ...base, role: 'excluded' }, time).kind).toBe('past');
    expect(availabilityText({ ...base, role: 'excluded' }, time).text).toContain('as last read');
  });
});

describe('gone reads before confirmation (M2; review of PR 59, item 4)', () => {
  it('two reads, not confirmed: the page looked gone and is still read', () => {
    expect(
      goneRunText(
        {
          gone: null,
          goneRun: {
            reason: 'not_found',
            since: '2026-12-01T10:45:00.000Z',
            reads: 2,
            storeWide: false,
          },
        },
        time,
      ),
    ).toBe(
      'This page looked gone on 2 reads since [2026-12-01] (the store says the page does not exist). It is not treated as gone so far and is still read as usual.',
    );
  });

  it('never restates a threshold the run may already meet (4 reads over 2 days)', () => {
    const text = goneRunText(
      {
        gone: null,
        goneRun: {
          reason: 'redirected_home',
          since: '2026-11-29T10:45:00.000Z',
          reads: 4,
          storeWide: false,
        },
      },
      time,
    );
    expect(text).toContain('4 reads since [2026-11-29]');
    expect(text).not.toMatch(/three|at least a day/);
  });

  it('several pages of the store look gone at once: said as a fact about the store now', () => {
    const text = goneRunText(
      {
        gone: null,
        goneRun: {
          reason: 'redirected_listing',
          since: '2026-11-30T19:45:00.000Z',
          reads: 3,
          storeWide: true,
        },
      },
      time,
    );
    expect(text).toContain('Several pages of this store look gone at the same time');
    expect(text).toContain('not treated as gone');
    expect(text).not.toMatch(/store_wide|withheld/);
  });

  it('nothing for a confirmed gone listing or one with no gone reads', () => {
    expect(goneRunText({ gone: null, goneRun: null }, time)).toBeNull();
  });
});

describe('a variant switch (M4)', () => {
  it('the new listing is headed by the product title and its version, not its address', () => {
    const heading = listingHeading({
      title: 'Bambu Lab A1 mini 3D Printer',
      url: 'https://www.print.example/products/a1-mini',
      variant: { label: 'A1 mini Combo', chosenBy: 'person', choices: [], seenAt: null },
    });
    expect(heading).toEqual({
      title: 'Bambu Lab A1 mini 3D Printer',
      version: 'A1 mini Combo',
      path: '/products/a1-mini',
    });
    // No title read yet: the page's path, never an internal `#variant=` address.
    expect(
      listingHeading({
        title: '',
        url: 'https://www.print.example/products/a1-mini',
        variant: null,
      }).title,
    ).toBe('/products/a1-mini');
  });

  it('followed listings come first', () => {
    const listings = [
      { id: 1, role: 'excluded' },
      { id: 2, role: 'tracked' },
      { id: 3, role: 'candidate' },
      { id: 4, role: 'tracked' },
    ];
    expect(sortListings(listings).map((l) => l.id)).toEqual([2, 4, 3, 1]);
  });

  it('says nothing about condition before the first read', () => {
    expect(showsCondition({ lastObservedAt: null })).toBe(false);
    expect(showsCondition({ lastObservedAt: '2026-12-01T00:00:00.000Z' })).toBe(true);
  });
});

describe('store trust (M5)', () => {
  const reasons = [
    'RDAP lists uicheck-printshop-q7.ca as registered on 2011-05-02 (UTC)',
    'Storefront links to a returns policy',
    'Storefront links to an imprint or legal notice',
    'Storefront displays a postal address',
    'Storefront states prepayment only',
    'uicheck-printshop-q7.ca is in the Tranco top 1M (rank 48213, list UICHK1 of 2026-11-26)',
  ];

  it('separates what speaks for the store from what to check, in words', () => {
    const points = trustPoints(reasons, NOW);
    expect(points.reassurances).toEqual([
      'Its domain was registered 15 years ago (2011-05-02).',
      'It links to a returns policy.',
      'It links to an imprint or legal notice.',
      'It shows a postal address.',
      'Its website is among the top million (rank 48213, Tranco list UICHK1 of 2026-11-26).',
    ]);
    expect(points.cautions).toEqual([
      'It says it takes payment in advance only: buyer protection of a card or pay-later may not apply.',
    ]);
  });

  it('a look-alike address and a domain registered weeks ago are points to check', () => {
    const points = trustPoints(
      [
        'Hostname resembles known storefront www.uicheck-lampshop-q7.ca',
        'RDAP lists uicheck-larnpshop-q7.ca as registered on 2026-11-12 (UTC)',
        'Something the directory says that this screen does not know',
      ],
      NOW,
    );
    expect(points.reassurances).toEqual([]);
    expect(points.cautions).toEqual([
      'Its address looks very like that of a known store (www.uicheck-lampshop-q7.ca): make sure this is the store you mean.',
      'Its domain was registered only 19 days ago (2026-11-12).',
      'Something the directory says that this screen does not know',
    ]);
  });

  it('ages in whole years, months or days', () => {
    expect(ageText('2012-03-04T00:00:00Z', NOW).text).toBe('14 years ago');
    expect(ageText('2026-09-01T00:00:00Z', NOW)).toEqual({
      text: '3 months ago',
      underAYear: true,
    });
    expect(ageText('2026-12-01T00:00:00Z', NOW).text).toBe('today');
  });
});

describe('a target the last price read already meets', () => {
  const target = (amountMinor: number, currency = 'CAD') => ({ amountMinor, currency });
  const watch = { status: 'active' } as const;
  const already =
    'The last price read at shop.example.ca, CA$119.95, is already at or under this target.';

  it('is said before the target is saved: below and at the target, never above it', () => {
    expect(atTargetText(watch, [base], target(12_000))).toBe(already);
    expect(atTargetText(watch, [base], target(11_995))).toBe(already);
    expect(atTargetText(watch, [base], target(11_994))).toBeNull();
    // Nothing typed, or nothing that can be read as an amount.
    expect(atTargetText(watch, [base], null)).toBeNull();
  });

  it('counts only a price an alert would compare with it', () => {
    const cases: [string, Partial<WatchListingView>][] = [
      ['another currency', { price: { ...base.price, effective: target(100, 'USD') } as never }],
      ['no price read', { price: null, freshness: 'none' }],
      ['a newer read in another currency', { otherCurrencyRead: base.price }],
      ['page gone', { gone: { at: '2026-11-29T17:17:57.954Z', reason: 'not_found' } }],
      ['blocked store', { trustTier: 'blocked' }],
      ['no longer followed', { role: 'excluded' }],
      ['only suggested', { role: 'candidate' }],
      ['a price of zero', { price: { ...base.price, effective: target(0) } as never }],
      ['held because it is not new', { alerts: { can: false, reason: 'condition', says: 'used' } }],
    ];
    for (const [name, change] of cases) {
      expect(atTargetText(watch, [{ ...base, ...change }], target(12_000)), name).toBeNull();
    }
  });

  it('says it of a paused watch and of a price not in stock, and not of an archived watch', () => {
    expect(atTargetText({ ...watch, status: 'paused' }, [base], target(12_000))).toBe(already);
    for (const availability of ['out', 'unknown'] as const) {
      expect(atTargetText(watch, [{ ...base, availability }], target(12_000))).toBe(already);
    }
    expect(atTargetText({ ...watch, status: 'archived' }, [base], target(12_000))).toBeNull();
  });

  it('names the store of the lowest price, one in stock first', () => {
    const at = (storeHost: string, amountMinor: number, availability: 'in' | 'out') => ({
      ...base,
      storeHost,
      availability,
      price: { ...base.price, effective: target(amountMinor) } as never,
    });
    const listings = [at('a.example', 9_000, 'in'), at('b.example', 8_000, 'in')];
    expect(atTargetText(watch, listings, target(10_000))).toContain('at b.example, CA$80.00,');
    expect(
      atTargetText(watch, [...listings, at('c.example', 7_000, 'out')], target(10_000)),
    ).toContain('at b.example, CA$80.00,');
  });
});

describe('a listing held because it is not new', () => {
  const held = (says: string, condition: WatchListingView['condition'] = 'refurbished') =>
    heldText({
      alerts: { can: false, reason: 'condition', says } as WatchListingView['alerts'],
      condition,
    });

  it('says what it reads as, and that no alert comes from it', () => {
    const line = (what: string) =>
      `This listing reads as ${what}, and this watch does not ask for that, so no alert comes from it.`;
    expect(held('open_box')).toBe(line('open box'));
    expect(held('refurbished')).toBe(line('refurbished'));
    expect(held('used')).toBe(line('used'));
    expect(held('for_parts')).toBe(line('for parts or repair'));
    // A word of a newer server's.
    expect(held('graded')).toBe(line('not new'));
  });

  it('says whose word it is where the condition beside it is new or not stated', () => {
    for (const condition of ['new', 'unknown'] as const) {
      expect(held('refurbished', condition), condition).toBe(
        'Its title or version reads as refurbished, and this watch does not ask for that, so no alert comes from it.',
      );
    }
  });

  it('is said for no other reason, nor of a listing that can alert or is not followed', () => {
    const condition = 'refurbished';
    for (const reason of ['marked_wrong', 'unconfirmed', 'gone', 'store_blocked'] as const) {
      expect(heldText({ alerts: { can: false, reason }, condition }), reason).toBeNull();
    }
    expect(heldText({ alerts: { can: true }, condition })).toBeNull();
    expect(heldText({ alerts: null, condition })).toBeNull();
    // An older server sends no such field.
    expect(heldText({} as WatchListingView)).toBeNull();
  });
});

describe('the lowest price of a history', () => {
  const read = (
    observationId: number,
    availability: HistoryPoint['availability'],
    effective: number | null = null,
    currency = 'HUF',
  ) => ({ observationId, availability, effective, currency }) as HistoryPoint;
  const price = (amountMinor: number) => ({ amountMinor, currency: 'HUF' });
  const verdict = (today: number | null, before: number | null) => ({
    today: today === null ? null : { observationId: 2, price: price(today) },
    lowestRecorded: before === null ? null : { observationId: 1, price: price(before) },
  });
  const both = [read(1, 'in', 149_000), read(2, 'in', 124_050)];

  it('is today’s when that is the lower, and never above the latest price beside it', () => {
    expect(lowestShown(verdict(124_050, 149_000), both)?.price).toEqual(price(124_050));
    expect(lowestShown(verdict(149_000, 124_050), both)?.price).toEqual(price(124_050));
    expect(lowestShown(verdict(null, 149_000), both)?.price).toEqual(price(149_000));
    expect(lowestShown(verdict(149_000, null), both)).toBeNull();
    expect(lowestShown(null, both)).toBeNull();
  });

  it('says in stock only of a read that said so', () => {
    const label = (points: HistoryPoint[], today = 124_050) =>
      lowestShown(verdict(today, 149_000), points)?.label;
    expect(label(both)).toBe('Lowest price in stock');
    const unstated = 'Lowest price, out-of-stock reads left out';
    const dearer = read(1, 'in', 149_000);
    expect(label([dearer, read(2, 'unknown', 124_050)])).toBe(unstated);
    // The same price at several reads: any that said in stock speaks for it, whichever was first.
    expect(label([dearer, read(2, 'unknown', 124_050), read(3, 'in', 124_050)])).toBe(
      'Lowest price in stock',
    );
    // The same figure in another currency is another price.
    expect(label([dearer, read(2, 'unknown', 124_050), read(3, 'in', 124_050, 'EUR')])).toBe(
      unstated,
    );
    expect(label([])).toBe(unstated);
  });
});

describe('what "Check now" says', () => {
  it('an answer this screen does not know claims nothing but that it was asked', () => {
    for (const watch of [undefined, null, {}, { state: 'later' }, { state: 'toString' }]) {
      expect(checkNowText(watch, time)).toBe('The check was asked for.');
    }
    expect(checkNowText({ state: 'not_due', nextCheckAt: null }, time)).toBe('Nothing is due yet.');
  });
});

it('the page is read again shortly only when a check is under way', () => {
  const states = [
    'due',
    'being_checked_or_soon',
    'not_due',
    'paused',
    'market_not_set',
    'nothing_followed',
  ];
  expect(states.filter((state) => checkUnderWay({ state }))).toEqual([
    'due',
    'being_checked_or_soon',
  ]);
  expect(checkUnderWay(undefined)).toBe(false);
});

describe('the room beside a chart for its prices', () => {
  const widthOf = (label: string) => label.length * 7;
  it('follows the longest label, and has room for the ticks', () => {
    expect(chartGutter(['HUF 1,240.50', 'HUF 990.00'], widthOf)).toBe(12 * 7 + 15);
    expect(chartGutter(['VND 123,456,789.00', ''], widthOf)).toBe(18 * 7 + 15);
    expect(chartGutter(['€5'], widthOf)).toBe(50);
    expect(chartGutter(null, widthOf)).toBe(50);
  });
});
