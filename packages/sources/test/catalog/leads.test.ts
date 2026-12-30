import { CATALOG_OFFER_DROP_REASONS } from '@agentic-dasher/shared';
import { describe, expect, it } from 'vitest';
import {
  CATALOG_DROP_REASONS,
  CATALOG_MAX_LEADS,
  CATALOG_MAX_LINK_LENGTH,
  type CatalogOutcome,
} from '../../src/index.ts';
import {
  CHECKOUT_A,
  CHECKOUT_B,
  catalog,
  clock,
  LINK_A,
  LINK_B,
  product,
  scripted,
  searchReply,
  T0,
} from './fixtures.ts';

async function answer(products: string[], extra: Record<string, unknown> = {}) {
  const { door } = scripted({ body: searchReply(products) });
  return catalog(door, clock()).once(extra);
}

function leadsOf(outcome: CatalogOutcome) {
  if (outcome.kind !== 'leads') throw new Error(`expected leads, got ${outcome.kind}`);
  return outcome.leads;
}

describe('leads, not prices', () => {
  it('names the shop, the page to re-read, what to match by and where the user goes', async () => {
    const [lead] = leadsOf(
      await answer([
        product(
          'a',
          ' Merino Crew Sock (3 pack) ',
          [
            {
              id: 'gid://shopify/ProductVariant/44521873211',
              title: 'Grey / M',
              url: LINK_A,
              checkoutUrl: CHECKOUT_A,
              amount: 2499,
              available: true,
              seller: {
                name: 'Merino Co.',
                id: 'gid://shopify/Shop/77',
                domain: 'merino-co.example',
              },
            },
          ],
          { brand: 'Merino Co' },
        ),
      ]),
    );
    expect(lead).toMatchObject({
      source: 'shopify_global_catalog',
      verified: false,
      title: 'Merino Crew Sock (3 pack)',
      variantTitle: 'Grey / M',
      shop: {
        name: 'Merino Co.',
        id: 'gid://shopify/Shop/77',
        domain: 'merino-co.example',
        host: 'merino-co.example',
      },
      readUrl: 'https://merino-co.example/products/crew-sock-3-pack?variant=44521873211',
      identifiers: {
        productId: 'gid://shopify/p/a',
        variantId: 'gid://shopify/ProductVariant/44521873211',
        brand: 'Merino Co',
        gtin: null,
        mpn: null,
        sku: null,
      },
      fetchedAt: T0,
    });
    expect(lead?.price?.fetchedAt).toBe(T0);
    expect(lead?.price?.at()).toEqual({
      unverifiedMinor: 2499,
      currency: 'CAD',
      available: true,
    });
  });

  it('drops and counts every offer priced in another currency than the one asked', async () => {
    // Shaped after the spike: 18 of 20 in the requested currency, others in AUD and USD.
    const products = Array.from({ length: 20 }, (_, i) =>
      product(`p${i}`, `Sock ${i}`, [
        { amount: 1000 + i, currency: i === 3 ? 'AUD' : i === 11 ? 'USD' : 'CAD' },
      ]),
    );
    const outcome = await answer(products);
    const leads = leadsOf(outcome);
    expect(leads).toHaveLength(18);
    expect(outcome.coverage.dropped).toEqual({
      other_currency: 2,
      no_link: 0,
      no_title: 0,
      duplicate: 0,
      over_cap: 0,
      malformed: 0,
    });
    for (const lead of leads) expect(lead.price?.at()?.currency).toBe('CAD');
    expect(leads.map((l) => l.title)).not.toContain('Sock 3');
  });

  it('reads the title and the link of a product once, however many offers it has', async () => {
    const rows = 5_000;
    const offers = Array.from({ length: rows }, () => ({ url: null }));
    const link = `${LINK_A}&pad=${'%20'.repeat(500)}`;
    const from = process.threadCpuUsage();
    const outcome = await answer([
      product('a', `${' '.repeat(1_000_000)}Sock`, offers, { url: link }),
    ]);
    const { user, system } = process.threadCpuUsage(from);
    expect((user + system) / 1_000).toBeLessThan(1_000);
    const { duplicate, over_cap } = outcome.coverage.dropped;
    expect(leadsOf(outcome).length + duplicate + over_cap).toBe(rows);
  });

  it('asks in the market currency and keeps only that one, whatever the country', async () => {
    const outcome = await answer(
      [
        product('a', 'Sock', [{ amount: 900, currency: 'EUR' }]),
        product('b', 'Sock', [{ amount: 900, currency: 'CAD' }]),
      ],
      { market: { country: 'DE', currency: 'EUR', language: 'de-DE' } },
    );
    expect(leadsOf(outcome).map((l) => l.price?.at()?.currency)).toEqual(['EUR']);
    expect(outcome.coverage.dropped.other_currency).toBe(1);
  });

  it('keeps an offer with no price as a lead with no hint; an amount it cannot read gives no hint', async () => {
    const leads = leadsOf(
      await answer([
        product('a', 'No Price', [{ amount: null }]),
        product('b', 'Huge', [{ amountRaw: '12345678901234567890' }]),
        product('c', 'Text Amount', [{ amount: '4500' }]),
        product('d', 'Decimal', [{ amountRaw: '45.5' }]),
      ]),
    );
    expect(leads.map((l) => [l.title, l.price])).toEqual([
      ['No Price', null],
      ['Huge', null],
      ['Text Amount', null],
      ['Decimal', null],
    ]);
  });

  it('counts offers with no usable link, no title, a repeated link or a malformed shape', async () => {
    const outcome = await answer([
      product('a', 'Plain http', [{ url: 'http://shop.example/products/a' }]),
      product('b', 'Credentials', [{ url: 'https://u:p@shop.example/products/b' }]),
      product('c', 'Relative', [{ url: '/products/c' }]),
      product('d', null, [{}]),
      product('e', 'Twice', [{ url: LINK_A }, { url: LINK_A }]),
      '"not a product"',
    ]);
    expect(leadsOf(outcome)).toHaveLength(1);
    expect(outcome.coverage.dropped).toMatchObject({
      no_link: 3,
      no_title: 1,
      duplicate: 1,
      malformed: 1,
    });
  });

  it('counts each offer past the most leads an answer gives (P2-V3-f1)', async () => {
    const offers = Array.from({ length: CATALOG_MAX_LEADS + 3 }, (_, i) => ({
      url: `https://shop.example/products/p${i}`,
    }));
    const outcome = await answer([product('a', 'Sock', offers)]);
    expect(leadsOf(outcome)).toHaveLength(CATALOG_MAX_LEADS);
    expect(outcome.coverage.dropped).toEqual({
      other_currency: 0,
      no_link: 0,
      no_title: 0,
      duplicate: 0,
      over_cap: 3,
      malformed: 0,
    });
  });

  it('says how many products came and how many there are, from the network and the cache (P2-V3)', async () => {
    // As Shopify answered on 2026-12-29: 10 products of 20 for a request without credentials.
    const products = Array.from({ length: 10 }, (_, i) =>
      product(`p${i}`, `Sock ${i}`, [{ currency: i < 4 ? 'USD' : 'CAD' }]),
    );
    const body = searchReply(products).replace('"total_count": 10', '"total_count": 20');
    const { door, sent } = scripted({ body });
    const { once } = catalog(door, clock());
    for (const servedFrom of ['network', 'cache']) {
      expect(await once()).toMatchObject({
        servedFrom,
        coverage: {
          leads: 6,
          dropped: { other_currency: 4 },
          returned: { products: 10, total: 20 },
        },
      });
    }
    expect(sent).toHaveLength(1);
  });

  it.each(['"many"', '-1', '2.5', 'null'])(
    'takes a total of %s for one the Catalog did not say',
    async (total) => {
      const reply = searchReply([product('a', 'Sock', [{}])]);
      const { door } = scripted({
        body: reply.replace('"total_count": 1', `"total_count": ${total}`),
      });
      const { coverage } = await catalog(door, clock()).once();
      expect(coverage.returned).toEqual({ products: 1, total: null });
    },
  );

  it('says nothing was returned when no answer could be read', async () => {
    for (const script of [{ status: 503 }, { status: 429 }, { body: 'not JSON' }]) {
      const { door } = scripted(script);
      expect((await catalog(door, clock()).once()).coverage.returned).toBeNull();
    }
  });

  it('keeps its drop reasons the first of the coverage record’s', () => {
    expect(CATALOG_OFFER_DROP_REASONS.slice(0, CATALOG_DROP_REASONS.length)).toEqual(
      CATALOG_DROP_REASONS,
    );
  });

  it('falls back to the product link when the variant has none', async () => {
    const [lead] = leadsOf(
      await answer([
        `{"id": "gid://shopify/p/z", "title": "Sock", "url": "https://z.example/products/sock?_gsid=x"}`,
      ]),
    );
    expect(lead?.outboundUrl).toBe('https://z.example/products/sock?_gsid=x');
    expect(lead?.readUrl).toBe('https://z.example/products/sock');
    expect(lead?.identifiers.variantId).toBeNull();
  });
});

describe('attribution kept intact (SOURCES.md §5 "Keep attribution intact")', () => {
  it('hands back the outbound and checkout links byte for byte, attribution and encoding included', async () => {
    const leads = leadsOf(
      await answer([
        product('a', 'Crew Sock', [
          {
            url: LINK_A,
            checkoutUrl: CHECKOUT_A,
            seller: {
              name: 'Merino Co.',
              id: 'gid://shopify/Shop/77',
              domain: 'merino-co.example',
            },
          },
        ]),
        product('b', 'Hiker Sock', [
          {
            url: LINK_B,
            checkoutUrl: CHECKOUT_B,
            seller: { name: 'Trail Feet', domain: 'trailfeet.example' },
          },
        ]),
      ]),
    );
    expect(leads.map((l) => [l.outboundUrl, l.checkoutUrl])).toEqual([
      [LINK_A, CHECKOUT_A],
      [LINK_B, CHECKOUT_B],
    ]);
    // `%2B` and `+` survive: a URL parser would have rewritten them.
    expect(leads[0]?.outboundUrl).toContain(
      '_gsid=Kq7v-Zp_3xE%2Bt&utm_source=shopify&utm_medium=catalog',
    );
    expect(leads[1]?.outboundUrl).toContain('shcgid=cg_1A2b&shclid=cl_ZZ9+x');
    expect(leads[0]?.shop).toMatchObject({ name: 'Merino Co.', id: 'gid://shopify/Shop/77' });
  });

  it('keeps a checkout link only under the outbound link rule: absolute https, no user-info, bounded', async () => {
    const long = `https://merino-co.example/cart/1:1?x=${'a'.repeat(CATALOG_MAX_LINK_LENGTH)}`;
    const leads = leadsOf(
      await answer([
        product('a', 'Script', [{ url: `${LINK_A}&v=1`, checkoutUrl: 'javascript:alert(1)' }]),
        product('b', 'Data', [{ url: `${LINK_A}&v=2`, checkoutUrl: 'data:text/html,<b>x</b>' }]),
        product('c', 'Plain', [{ url: `${LINK_A}&v=3`, checkoutUrl: 'http://shop.example/cart' }]),
        product('d', 'Creds', [
          { url: `${LINK_A}&v=4`, checkoutUrl: 'https://u:p@shop.example/c' },
        ]),
        product('e', 'Relative', [{ url: `${LINK_A}&v=5`, checkoutUrl: '/cart/1:1' }]),
        product('f', 'Long', [{ url: `${LINK_A}&v=6`, checkoutUrl: long }]),
        product('g', 'Good', [{ url: `${LINK_A}&v=7`, checkoutUrl: CHECKOUT_A }]),
      ]),
    );
    expect(leads.map((l) => [l.title, l.checkoutUrl])).toEqual([
      ['Script', null],
      ['Data', null],
      ['Plain', null],
      ['Creds', null],
      ['Relative', null],
      ['Long', null],
      ['Good', CHECKOUT_A],
    ]);
  });

  it('drops an offer whose outbound link is longer than the bound', async () => {
    const long = `https://merino-co.example/products/x?y=${'a'.repeat(CATALOG_MAX_LINK_LENGTH)}`;
    const outcome = await answer([product('a', 'Long', [{ url: long }]), product('b', 'Ok', [{}])]);
    expect(leadsOf(outcome).map((l) => l.title)).toEqual(['Ok']);
    expect(outcome.coverage.dropped.no_link).toBe(1);
  });

  it('re-reads the shop without the attribution parameters and keeps the variant', async () => {
    const leads = leadsOf(
      await answer([
        product('a', 'Crew Sock', [{ url: LINK_A }]),
        product('b', 'Hiker Sock', [{ url: `${LINK_B}&utm_campaign=c1#reviews` }]),
      ]),
    );
    expect(leads.map((l) => l.readUrl)).toEqual([
      'https://merino-co.example/products/crew-sock-3-pack?variant=44521873211',
      'https://trailfeet.example/products/hiker-sock?variant=901',
    ]);
  });
});
