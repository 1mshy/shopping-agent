// The watch page and the alerts page as they are drawn, without a browser (P2-V1): the words beside a
// reference, a target already met, and an alert's kind. What a press then does is not shown here.
import type { NotificationItem, WatchListingView, WatchView } from '@agentic-dasher/shared';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { AlertCard } from './Alerts.tsx';
import { ReferenceLine, Rules } from './WatchDetail.tsx';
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
