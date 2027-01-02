// The watch page and the alerts page as they are drawn, without a browser (P2-V1): the words beside a
// reference, a target already met, and an alert's kind. What a press then does is not shown here.
import type { NotificationItem, WatchListingView, WatchView } from '@agentic-dasher/shared';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { t } from '../strings.ts';
import { AlertCard } from './Alerts.tsx';
import { ListingCard, ReferenceLine, Rules } from './WatchDetail.tsx';
import { WatchCard } from './Watches.tsx';

const cad = (amountMinor: number) => ({ amountMinor, currency: 'CAD' as const });
const watch: WatchView = {
  id: 1,
  kind: 'query',
  input: 'Widget',
  market: 'CA',
  currency: 'CAD',
  rules: { targetPrice: cad(9_000), dropBasisPoints: null, restock: false },
  targetCurrencyMismatch: false,
  cooldownSeconds: 43_200,
  status: 'active',
  alerts: { can: true },
  noShopReadable: false,
  createdAt: '2026-11-20T09:00:00.000Z',
  pausedAt: null,
  archivedAt: null,
  restockEnabledAt: null,
  reference: { price: cad(8_000), kind: 'median_verified' },
  lookup: null,
  counts: { tracked: 1, candidate: 0, excluded: 0 },
  lastAlerts: { price_drop: null, restock: null },
};
const listing = {
  role: 'tracked',
  storeHost: 'lights.example.ca',
  trustTier: 'known',
  price: { effective: cad(8_000), sticker: null, observedAt: '2026-11-20T09:01:00.000Z' },
  availability: 'in',
  otherCurrencyRead: null,
  gone: null,
} as unknown as WatchListingView;

const WORDS = 'worked out from one or more past reads of this product';

describe('the reference price', () => {
  it('has the same words for how it came on the list and on the watch’s own page', () => {
    for (const html of [
      renderToStaticMarkup(<WatchCard watch={watch} onOpen={() => {}} />),
      renderToStaticMarkup(<ReferenceLine watch={watch} />),
    ]) {
      expect(html).toContain('CA$80.00');
      expect(html).toContain(`(${WORDS})`);
    }
    const set = { ...watch, reference: { price: cad(8_000), kind: 'user_confirmed' as const } };
    expect(renderToStaticMarkup(<ReferenceLine watch={set} />)).toContain('(set by you)');
    const none = renderToStaticMarkup(<ReferenceLine watch={{ ...watch, reference: null }} />);
    expect(none).toContain('none yet');
    expect(none).not.toContain('(');
  });
});

describe('the rules of a watch', () => {
  const drawn = (over: Partial<WatchView> = {}) =>
    renderToStaticMarkup(
      <Rules
        watch={{ ...watch, ...over }}
        listings={[listing]}
        marketCurrency="CAD"
        onSave={() => {}}
        onSaved={() => {}}
        onStale={async () => {}}
      />,
    );
  it('say when the target typed is already met by the last price read', () => {
    expect(drawn()).toContain(
      'The last price read at lights.example.ca, CA$80.00, is already at or under this target.',
    );
    const under = { targetPrice: cad(7_999), dropBasisPoints: null, restock: false };
    expect(drawn({ rules: under })).not.toContain('already at or under');
    // A target of zero is none.
    const zero = { targetPrice: cad(0), dropBasisPoints: null, restock: false };
    expect(drawn({ rules: zero })).not.toContain('already at or under');
  });
});

describe('why the last read of a listing failed', () => {
  const card = (
    lastError: string | null,
    over: Partial<WatchListingView> = {},
    status: WatchView['status'] = 'active',
  ) =>
    renderToStaticMarkup(
      <ListingCard
        watch={{ ...watch, status }}
        listing={{
          ...listing,
          listingId: 5,
          addedBy: 'user',
          url: 'https://lights.example.ca/products/widget',
          title: 'Widget',
          trustReasons: [],
          condition: 'new',
          conditionUnknown: false,
          alerts: { can: true },
          currency: 'CAD',
          freshness: 'stale',
          availabilityAt: null,
          lastObservedAt: '2026-11-20T09:01:00.000Z',
          lastReadAt: '2026-11-21T09:01:00.000Z',
          consecutiveErrors: lastError === null ? 0 : 2,
          lastError: lastError as WatchListingView['lastError'],
          nextCheckAt: null,
          variant: null,
          goneRun: null,
          blocked: false,
          product: null,
          ...over,
        }}
        listings={[]}
        onChanged={() => {}}
        archived={false}
      />,
    );
  const OLD = 'the page was read but showed no price for this product.';
  it('is said in the list of facts and, where something else answered, above it (P2-S14)', () => {
    for (const [cause, fact, above] of [
      ['other_id_here', 'is no longer the one this listing had', 'it is read again by itself'],
      ['other_id_elsewhere', 'a product at another address', 'paste it on the Watches page'],
      ['not_a_product_page', 'the link led to what looks like', 'paste the address of that page'],
    ] as const) {
      const html = card(cause);
      const facts = html.indexOf('<dl');
      expect(html.indexOf(fact, facts), cause).toBeGreaterThan(facts);
      const warning = html.indexOf(above);
      expect(warning, cause).toBeGreaterThan(html.indexOf('<p class="msg warn">'));
      expect(warning, cause).toBeLessThan(facts);
      expect(html, cause).not.toContain(OLD);
      expect(html, cause).not.toContain(cause);
    }
  });
  it('is said above the facts of a listing whose page is confirmed gone too, after the gone line', () => {
    const html = card('other_id_here', {
      gone: { at: '2026-11-19T09:01:00.000Z', reason: 'not_found' },
      blocked: true,
    });
    const goneLine = html.indexOf('if the page shows this product again');
    const refused = html.indexOf('it is read again by itself');
    expect(goneLine).toBeGreaterThan(-1);
    expect(refused).toBeGreaterThan(goneLine);
    expect(refused).toBeLessThan(html.indexOf('<dl'));
  });
  it('is as it was for a page without a price, also one stored before, and gone after a good read', () => {
    expect(card('no_price')).toContain(OLD);
    expect(card('no_price')).not.toContain('msg warn');
    // P2-W3b: a page that was refused before it was read has words of its own.
    expect(card('too_much_work')).toContain('the page is too large or too complex for this app');
    expect(card('too_much_work')).not.toContain(OLD);
    expect(card('too_much_work')).not.toContain('msg warn');
    expect(card('variant_not_found')).toContain('this app found no version on the page');
    expect(card('variant_not_found')).not.toContain(OLD);
    expect(card('variant_not_found')).not.toContain('msg warn');
    expect(card(null)).not.toContain('Last read failed because');
    expect(card(null)).not.toContain('msg warn');
    // What a page of an older build does with a reason it does not know.
    expect(card('newer_code')).toContain('of a problem this screen cannot name.');
    expect(card('newer_code')).toContain('(code: newer_code)');
    expect(card('newer_code')).not.toContain('msg warn');
  });
  // P2-W7: what helps is to choose the version, on the card or on the store's own page.
  const variant = { label: 'S', chosenBy: 'default', choices: [], seenAt: null } as const;
  /** As a refused default leaves it: the last read saw the variants, none of them followed. */
  const seen = {
    label: null,
    chosenBy: 'link',
    choices: [{ key: 'sku:M', label: 'M' }],
    seenAt: '2026-11-21T09:01:00.000Z',
  } as const;
  const taken = { at: '2026-11-20T09:00:00.000Z', before: '900' };
  const product = { now: '700', refused: null, taken, ended: null };
  const advice = /on the Watches page|Choose yours under/g;
  it.each<[string, Partial<WatchListingView>, 'open' | 'choose']>([
    ['a version followed', { variant }, 'open'],
    ['none followed yet', {}, 'open'],
    ['a version of a product the person took for theirs', { variant, product }, 'open'],
    ['variants the last read saw', { variant: seen }, 'choose'],
    ['the same of a product the person took for theirs', { variant: seen, product }, 'choose'],
  ])('gives the advice for a version not found once on a card: %s', (_case, over, which) => {
    const html = card('variant_not_found', over);
    expect(html).toContain(`<p>${t.versionAdvice[which]}</p>`);
    expect(html.match(advice)).toHaveLength(1);
  });
  it('sends the person to a control that the card has', () => {
    const html = card('variant_not_found', { variant: seen });
    expect(html).toContain(`>${t.otherVariant}</label>`);
    expect(html).toContain(`>${t.trackVariant}</button>`);
  });
  it.each<[string, Partial<WatchListingView>, WatchView['status']]>([
    ['no longer followed', { role: 'excluded' }, 'active'],
    ['only suggested', { role: 'candidate' }, 'active'],
    ['of a paused watch', {}, 'paused'],
    ['of an archived watch', {}, 'archived'],
  ])('gives the reason and no advice on a listing %s', (_case, over, status) => {
    for (const v of [variant, seen]) {
      const html = card('variant_not_found', { variant: v, ...over }, status);
      expect(html).toContain('this app found no version on the page');
      expect(html.match(advice)).toBeNull();
    }
  });
  it('gives it as before after a read that showed no price: only of a product taken', () => {
    expect(card('no_price', { variant }).match(advice)).toBeNull();
    expect(card('no_price', { variant, product }).match(advice)).toHaveLength(1);
  });
});

describe('"This is still my product" on a card (P2-S18)', () => {
  const drawn = (over: Partial<WatchListingView>) =>
    renderToStaticMarkup(
      <ListingCard
        watch={watch}
        listing={{
          ...listing,
          ...{ trustReasons: [], url: 'https://x.example/', title: 'W', alerts: { can: true } },
          ...{ variant: null, goneRun: null },
          ...over,
        }}
        listings={[]}
        onChanged={() => {}}
        archived={false}
      />,
    );
  it('has its button right after why the read was refused, described by the words beside it', () => {
    const product = { now: '900', refused: '700', taken: null, ended: null };
    const html = drawn({ listingId: 5, lastError: 'other_id_here', product });
    const refused = html.indexOf('it is read again by itself');
    const hint = html.indexOf('<p id="product-5-offer">If it is your product');
    const button = html.indexOf('aria-describedby="product-5-offer"');
    expect(refused).toBeGreaterThan(-1);
    expect(hint).toBeGreaterThan(refused);
    expect(button).toBeGreaterThan(hint);
    expect(html).toContain('>This is still my product: use its prices</button>');
    expect(html).not.toContain('after all');
  });
  it('shows both where a third number answers after the word was given', () => {
    const product = {
      ...{ now: '700', refused: '500' },
      taken: { at: '2026-11-20T09:00:00.000Z', before: '900' },
      ended: null,
    };
    const html = drawn({ listingId: 5, lastError: 'other_id_here', product });
    expect(html).toContain('>This is still my product: use its prices</button>');
    expect(html).toContain('aria-describedby="product-5-taken"');
    expect(html).toContain('>This is not my product after all: stop using its prices</button>');
  });
  it('says that the word ended by itself after why the read was refused and before the offer', () => {
    const product = { now: '900', refused: '700', taken: null, ended: '2026-11-20T09:00:00.000Z' };
    const html = drawn({ listingId: 5, lastError: 'other_id_here', product });
    const at = ['it is read again by itself', 'and that ended it', 'You can say it again.'].map(
      (x) => html.indexOf(x),
    );
    const places = [...at, html.indexOf('<p id="product-5-offer">')];
    expect(places).not.toContain(-1);
    expect(places).toEqual([...places].sort((a, b) => a - b));
    const alone = drawn({ lastError: null, product: { ...product, refused: null } });
    expect(alone).toContain('and that ended it');
    expect(alone).not.toMatch(/say it again|<button[^>]*>This is/);
  });
  it('shows none of it on a listing with nothing to say', () => {
    const html = drawn({
      product: { now: '900', refused: null, taken: null, ended: null },
      lastError: null,
    });
    expect(html).not.toMatch(/still (my|your) product|after all|ended it/);
  });
});

describe('an alert in the feed', () => {
  const item: NotificationItem = {
    eventId: 1,
    kind: 'price_drop',
    createdAt: '2026-11-20T09:01:00.000Z',
    watchId: 1,
    listingId: 1,
    title: 'Price alert: Widget',
    body: 'CA$80.00 at lights.example.ca when read for this alert',
    url: 'https://lights.example.ca/products/widget',
    inApp: 'accepted',
  };
  it('says its kind in words, and a kind it does not know beside a sentence', () => {
    const html = renderToStaticMarkup(<AlertCard item={item} />);
    expect(html).toContain('price alert');
    expect(html).not.toContain('price_drop');
    expect(html).toContain('href="https://lights.example.ca/products/widget"');
    const other = renderToStaticMarkup(<AlertCard item={{ ...item, kind: 'odd' as never }} />);
    expect(other).toContain('another kind of notice');
    expect(other).toContain('(code: odd)');
  });
});
