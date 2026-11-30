// Currency steering on Shopify (the owner's ruling of 2026-11-29, S§5.2 "Currency steering"): a
// `.js` read whose platform answer states another currency than the desired one is asked once more
// with Shopify's `?currency=<desired>`, under the same market prefix, and that answer stands only
// when Shopify itself then states the desired currency (the cookie on that response, else the
// `.json` view under the same parameter, else `/cart.js`). Hand-written answers: none is evidence of
// how a real store answers `?currency=`.
import { describe, expect, it } from 'vitest';
import { shopifyReader } from '../../src/platform/shopify.ts';
import type { Market, StoreHints } from '../../src/read/contract.ts';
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
    expect(read.steering).toMatchObject({
      desired: 'CAD',
      stated: 'USD',
      outcome: 'steered',
      via: 'shopify_currency',
      url: STEERED,
    });
  });

  it('keeps the market prefix and the URL variant: ?currency= is added to the market’s .js', async () => {
    const prefixed = `${SHOP}/en-us/products/pla-pro.js`;
    const { context, sent } = fakeContext({
      [prefixed]: js(PLA_US, 'USD'),
      [`${prefixed}?currency=CAD`]: js(PLA, 'CAD'),
    });
    const read = expectRead(
      await shopifyReader.read(request(`${SHOP}/en-us/products/pla-pro?variant=1`), context),
    );
    expect(sent.map((s) => s.url)).toEqual([prefixed, `${prefixed}?currency=CAD`]);
    expect(read).toMatchObject({
      currency: 'CAD',
      sticker: 3699,
      identifiers: { externalId: '1' },
    });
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
      via: 'shopify_currency',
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
