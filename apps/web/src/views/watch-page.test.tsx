// The watch page and the alerts page as they are drawn, without a browser (P2-V1): the words beside a
// reference, a target already met, and an alert's kind. What a press then does is not shown here.
import type { NotificationItem, WatchListingView, WatchView } from '@agentic-dasher/shared';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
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
  const card = (lastError: string | null, over: Partial<WatchListingView> = {}) =>
    renderToStaticMarkup(
      <ListingCard
        watch={watch}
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
          ...over,
        }}
        onChanged={() => {}}
        archived={false}
      />,
    );
  const OLD = 'the page was read but showed no price for this product.';
  it('is said in the list of facts and, where something else answered, above it (P2-S14)', () => {
    for (const [cause, fact, above] of [
      ['other_id_here', 'is no longer the one this listing had', 'There is no button here'],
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
    const refused = html.indexOf('There is no button here');
    expect(goneLine).toBeGreaterThan(-1);
    expect(refused).toBeGreaterThan(goneLine);
    expect(refused).toBeLessThan(html.indexOf('<dl'));
  });
  it('is as it was for a page without a price, also one stored before, and gone after a good read', () => {
    expect(card('no_price')).toContain(OLD);
    expect(card('no_price')).not.toContain('msg warn');
    expect(card(null)).not.toContain('Last read failed because');
    expect(card(null)).not.toContain('msg warn');
    // What a page of an older build does with a reason it does not know.
    expect(card('newer_code')).toContain('of a problem this screen cannot name.');
    expect(card('newer_code')).toContain('(code: newer_code)');
    expect(card('newer_code')).not.toContain('msg warn');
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
