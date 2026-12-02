// Currency steering on Shopify (the owner's rulings of 2026-11-29, S§5.2 "Currency steering",
// "proven billing only"): a `.js` read whose platform answer states another currency than the
// read's target (the listing's own currency, else the desired one) is asked once more with
// Shopify's `?currency=<target>`, under the same market prefix and in a cookie session of its own,
// and that answer stands only when Shopify itself then states the target currency (the
// `cart_currency` cookie on that response, else the `.json` view under the same parameter, else
// `/cart.js`): a platform answer, which is the billing evidence the ruling asks for. Hand-written
// answers: none is evidence of how a real store answers `?currency=`.
import { CookieJars } from '@agentic-dasher/fetch';
import { describe, expect, it } from 'vitest';
import { shopifyReader } from '../../src/platform/shopify.ts';
import type { Market, ReaderContext, StoreHints } from '../../src/read/contract.ts';
import { createSteeringMemory } from '../../src/read/steer.ts';
import { expectRead, fakeContext, fixture, MARKET_CA, type Reply, request } from './fake.ts';

const SHOP = 'https://shop.example.com';
const PLA = fixture('shopify/pla-pro.js.json');
const PLA_US = fixture('shopify/pla-pro-us.js.json');
const JS = `${SHOP}/products/pla-pro.js`;
const STEERED = `${SHOP}/products/pla-pro.js?currency=CAD`;

function cookie(code: string): string {
  return `cart_currency=${code}; path=/; expires=Wed, 09 Dec 2026 12:00:00 GMT; SameSite=Lax`;
}

function js(body: string, currency: string | null, extra: Partial<Reply> = {}): Reply {
  return {
    body,
    contentType: 'text/javascript; charset=utf-8',
    setCookies: currency === null ? [] : [cookie(currency)],
    ...extra,
  };
}

function hints(extra: Partial<StoreHints> = {}): StoreHints {
  return {
    platform: 'shopify',
    marketPrefix: '',
    country: null,
    baseCurrency: 'unknown',
    locale: null,
    ...extra,
  };
}

describe('shopifyReader: steering to the desired currency with ?currency=', () => {
  it('a USD answer is asked again with ?currency=CAD; Shopify then states CAD: the CAD read stands', async () => {
    const { context, sent } = fakeContext({
      [JS]: js(PLA_US, 'USD'),
      [STEERED]: js(PLA, 'CAD'),
    });
    const read = expectRead(await shopifyReader.read(request(`${SHOP}/products/pla-pro`), context));
    expect(sent.map((s) => [s.url, s.rung])).toEqual([
      [JS, 'api'],
      [STEERED, 'api'],
    ]);
    expect(read.currency).toBe('CAD');
    expect(read.sticker).toBe(3699);
    expect(read.steering).toEqual({
      target: 'CAD',
      stated: 'USD',
      outcome: 'steered',
      via: 'shopify_markets',
      element: 'query_parameter',
      url: STEERED,
      detail: 'Shopify states CAD under ?currency=CAD',
    });
  });

  it('review L3: never under another market’s prefix: /en-us is not steered to CAD for a CA user', async () => {
    // The /en-us price list shown in CAD would be another market's prices, converted.
    const prefixed = `${SHOP}/en-us/products/pla-pro.js`;
    const { context, sent } = fakeContext({
      [prefixed]: js(PLA_US, 'USD'),
      [`${prefixed}?currency=CAD`]: js(PLA, 'CAD'),
    });
    const read = expectRead(
      await shopifyReader.read(request(`${SHOP}/en-us/products/pla-pro?variant=1`), context),
    );
    expect(sent.map((s) => s.url)).toEqual([prefixed]);
    expect(read).toMatchObject({ currency: 'USD', sticker: 2599 });
    expect(read.steering).toMatchObject({
      outcome: 'other_market',
      via: 'shopify_markets',
      url: null,
    });
    expect(read.steering?.detail).toContain('/en-us');
  });

  it('under the user’s own market’s locale prefix (/en-ca, /fr-ca) the URL variant is kept and ?currency= is added', async () => {
    for (const locale of ['en-ca', 'fr-ca']) {
      const prefixed = `${SHOP}/${locale}/products/pla-pro.js`;
      const { context, sent } = fakeContext({
        [prefixed]: js(PLA_US, 'USD'),
        [`${prefixed}?currency=CAD`]: js(PLA, 'CAD'),
      });
      const read = expectRead(
        await shopifyReader.read(request(`${SHOP}/${locale}/products/pla-pro?variant=1`), context),
      );
      expect(sent.map((s) => s.url)).toEqual([prefixed, `${prefixed}?currency=CAD`]);
      expect(read).toMatchObject({
        currency: 'CAD',
        sticker: 3699,
        identifiers: { externalId: '1' },
      });
    }
  });

  it('with no cookie on the steered answer, the .json view under ?currency=CAD may state CAD', async () => {
    const view = JSON.stringify({
      product: { variants: [{ id: 1, price: '36.99', price_currency: 'CAD' }] },
    });
    const { context, sent } = fakeContext({
      [JS]: js(PLA_US, 'USD'),
      [STEERED]: js(PLA, null),
      [`${SHOP}/products/pla-pro.json?currency=CAD`]: { body: view },
    });
    const read = expectRead(
      await shopifyReader.read(request(`${SHOP}/products/pla-pro?variant=1`), context),
    );
    expect(sent.map((s) => s.url)).toEqual([
      JS,
      STEERED,
      `${SHOP}/products/pla-pro.json?currency=CAD`,
    ]);
    expect(read).toMatchObject({ currency: 'CAD', sticker: 3699 });
    expect(read.steering?.outcome).toBe('steered');
  });

  it('Shopify still states USD: the first USD read stands, steering failed, never relabelled', async () => {
    const { context, sent } = fakeContext({
      [JS]: js(PLA_US, 'USD'),
      [STEERED]: js(PLA_US, 'USD'),
    });
    const read = expectRead(await shopifyReader.read(request(`${SHOP}/products/pla-pro`), context));
    expect(sent.map((s) => s.url)).toEqual([JS, STEERED]);
    expect(read).toMatchObject({ currency: 'USD', sticker: 2599 });
    expect(read.steering).toMatchObject({
      outcome: 'failed',
      via: 'shopify_markets',
      url: STEERED,
    });
    expect(read.steering?.detail).toContain('USD');
  });

  it('the steered answer states no currency, 404s or is redirected to another market: the USD read stands', async () => {
    const answers: Reply[] = [
      js(PLA, null),
      { status: 404, body: 'gone' },
      js(PLA, 'CAD', { finalUrl: `${SHOP}/en-ca/products/pla-pro.js?currency=CAD` }),
    ];
    for (const steered of answers) {
      const { context } = fakeContext({ [JS]: js(PLA_US, 'USD'), [STEERED]: steered });
      const read = expectRead(
        await shopifyReader.read(request(`${SHOP}/products/pla-pro`), context),
      );
      expect(read).toMatchObject({ currency: 'USD', sticker: 2599 });
      expect(read.steering?.outcome).toBe('failed');
    }
  });

  it('a read already in the desired currency, of unknown currency, or refused is not steered', async () => {
    const cases: [Reply, string][] = [
      [js(PLA, 'CAD'), 'read'],
      [js(PLA, null), 'read'],
      [js(PLA_US, 'USD', { finalUrl: `${SHOP}/en-us/products/pla-pro.js` }), 'no_read'],
    ];
    for (const [answer, kind] of cases) {
      const { context, sent } = fakeContext({ [JS]: answer });
      const outcome = await shopifyReader.read(request(`${SHOP}/products/pla-pro`), context);
      expect(outcome.kind).toBe(kind);
      expect(sent.map((s) => s.url).filter((u) => u.includes('currency='))).toEqual([]);
      if (outcome.kind === 'read') expect(outcome.read.steering).toBeUndefined();
    }
  });

  it('steers to the desired currency the market carries', async () => {
    const market: Market = { ...MARKET_CA, desiredCurrency: 'USD' };
    const { context, sent } = fakeContext({
      [JS]: js(PLA, 'CAD'),
      [`${JS}?currency=USD`]: js(PLA_US, 'USD'),
    });
    const read = expectRead(
      await shopifyReader.read(request(`${SHOP}/products/pla-pro`, { market }), context),
    );
    expect(sent.map((s) => s.url)).toEqual([JS, `${JS}?currency=USD`]);
    expect(read).toMatchObject({ currency: 'USD', sticker: 2599 });
  });

  it('under a pinned market prefix the steered .js stays in that market', async () => {
    const pinned = `${SHOP}/en-ca/products/pla-pro.js`;
    const { context, sent } = fakeContext({
      [pinned]: js(PLA_US, 'USD'),
      [`${pinned}?currency=CAD`]: js(PLA, 'CAD'),
    });
    const read = expectRead(
      await shopifyReader.read(
        request(`${SHOP}/products/pla-pro`, { store: hints({ marketPrefix: '/en-ca' }) }),
        context,
      ),
    );
    expect(sent.map((s) => s.url)).toEqual([pinned, `${pinned}?currency=CAD`]);
    expect(read.currency).toBe('CAD');
  });
});

/** Records every request a reader made, with all its fields. */
function recording(context: ReaderContext): {
  context: ReaderContext;
  seen: Parameters<ReaderContext['get']>[0][];
} {
  const seen: Parameters<ReaderContext['get']>[0][] = [];
  return {
    seen,
    context: {
      ...context,
      get: (r) => {
        seen.push(r);
        return context.get(r);
      },
    },
  };
}

describe('review of PR 55: Shopify steering to the listing’s currency, in a session of its own', () => {
  it('H2: a listing that adopted USD keeps reading USD: no ?currency= is asked', async () => {
    const { context, sent } = fakeContext({ [JS]: js(PLA_US, 'USD'), [STEERED]: js(PLA, 'CAD') });
    const read = expectRead(
      await shopifyReader.read(
        request(`${SHOP}/products/pla-pro`, { listingCurrency: 'USD' }),
        context,
      ),
    );
    expect(sent.map((s) => s.url)).toEqual([JS]);
    expect(read).toMatchObject({ currency: 'USD', sticker: 2599 });
    expect(read.steering).toBeUndefined();
  });

  it('H2: a listing that adopted USD, answered in CAD, is steered to USD', async () => {
    const { context, sent } = fakeContext({
      [JS]: js(PLA, 'CAD'),
      [`${JS}?currency=USD`]: js(PLA_US, 'USD'),
    });
    const read = expectRead(
      await shopifyReader.read(
        request(`${SHOP}/products/pla-pro`, { listingCurrency: 'USD' }),
        context,
      ),
    );
    expect(sent.map((s) => s.url)).toEqual([JS, `${JS}?currency=USD`]);
    expect(read).toMatchObject({ currency: 'USD', sticker: 2599 });
    expect(read.steering).toMatchObject({ target: 'USD', stated: 'CAD', outcome: 'steered' });
  });

  it('H2: every steered request uses one cookie session of its own and is optional; the first read uses the host’s', async () => {
    const view = JSON.stringify({ product: { variants: [{ id: 1 }] } });
    const base = fakeContext({
      [JS]: js(PLA_US, 'USD'),
      [STEERED]: js(PLA, null),
      [`${SHOP}/products/pla-pro.json?currency=CAD`]: { body: view },
      [`${SHOP}/cart.js?currency=CAD`]: { body: JSON.stringify({ currency: 'CAD' }) },
    });
    const { context, seen } = recording(base.context);
    const read = expectRead(
      await shopifyReader.read(request(`${SHOP}/products/pla-pro?variant=1`), context),
    );
    expect(read.currency).toBe('CAD');
    expect(seen.map((r) => r.url)).toEqual([
      JS,
      STEERED,
      `${SHOP}/products/pla-pro.json?currency=CAD`,
      `${SHOP}/cart.js?currency=CAD`,
    ]);
    const [first, ...steered] = seen;
    expect(first?.session).toBeUndefined();
    expect(first?.optional).toBeUndefined();
    expect(steered.every((r) => r.session instanceof CookieJars)).toBe(true);
    expect(new Set(steered.map((r) => r.session)).size).toBe(1);
    expect(steered.every((r) => r.optional === true)).toBe(true);
  });

  it('L4: a steered .js refused, gone or rate limited says what happened', async () => {
    const cases: [Reply, string][] = [
      [{ outcome: { kind: 'refused_by_policy', rung: 'api', reason: 'budget' } }, 'budget'],
      [{ outcome: { kind: 'refused_by_policy', rung: 'api', reason: 'robots' } }, 'robots'],
      [{ status: 404, body: 'gone' }, 'not_found'],
      [{ status: 429 }, 'rate_limited'],
    ];
    for (const [steered, expected] of cases) {
      const { context } = fakeContext({ [JS]: js(PLA_US, 'USD'), [STEERED]: steered });
      const read = expectRead(
        await shopifyReader.read(request(`${SHOP}/products/pla-pro`), context),
      );
      expect(read).toMatchObject({ currency: 'USD', sticker: 2599 });
      expect(read.steering?.outcome).toBe('failed');
      expect(read.steering?.detail).toContain(expected);
      expect(read.steering?.detail).not.toContain('nothing of its kind');
    }
  });

  it('L2: a store that does not take ?currency= is held for that market and currency; a 429 is not held', async () => {
    const memory = createSteeringMemory();
    const still = fakeContext({ [JS]: js(PLA_US, 'USD'), [STEERED]: js(PLA_US, 'USD') });
    await shopifyReader.read(request(`${SHOP}/products/pla-pro`), {
      ...still.context,
      steering: memory,
    });
    expect(still.sent.map((s) => s.url)).toEqual([JS, STEERED]);

    const again = fakeContext({ [JS]: js(PLA_US, 'USD'), [STEERED]: js(PLA, 'CAD') });
    const read = expectRead(
      await shopifyReader.read(request(`${SHOP}/products/pla-pro`), {
        ...again.context,
        steering: memory,
      }),
    );
    expect(again.sent.map((s) => s.url)).toEqual([JS]);
    expect(read).toMatchObject({ currency: 'USD', sticker: 2599 });
    expect(read.steering).toMatchObject({ outcome: 'held', via: 'shopify_markets' });
    expect(read.steering?.detail).toContain('still states USD');

    // Another product of the same store and market is held too; the store under another target
    // currency (a listing that adopted EUR) is not.
    const other = fakeContext({ [`${SHOP}/products/other.js`]: js(PLA_US, 'USD') });
    const otherRead = expectRead(
      await shopifyReader.read(request(`${SHOP}/products/other`), {
        ...other.context,
        steering: memory,
      }),
    );
    expect(other.sent).toHaveLength(1);
    expect(otherRead.steering?.outcome).toBe('held');
    const eur = fakeContext({ [JS]: js(PLA_US, 'USD') });
    await shopifyReader.read(request(`${SHOP}/products/pla-pro`, { listingCurrency: 'EUR' }), {
      ...eur.context,
      steering: memory,
    });
    expect(eur.sent.map((s) => s.url)).toEqual([JS, `${JS}?currency=EUR`]);

    const fresh = createSteeringMemory();
    for (const passing of [
      { status: 429 },
      { outcome: { kind: 'refused_by_policy', rung: 'api', reason: 'budget' } } as Reply,
      { status: 503 },
    ]) {
      const limited = fakeContext({ [JS]: js(PLA_US, 'USD'), [STEERED]: passing });
      await shopifyReader.read(request(`${SHOP}/products/pla-pro`), {
        ...limited.context,
        steering: fresh,
      });
      expect(limited.sent.map((s) => s.url)).toEqual([JS, STEERED]);
    }
  });
});
