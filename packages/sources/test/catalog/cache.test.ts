// Shopify's caching limits (lab/catalog/SOURCES.md §5): price and availability at most 10 minutes,
// other metadata at most 24 hours. Checked at both edges of each lifetime with an injected clock.
import { describe, expect, it } from 'vitest';
import {
  CATALOG_METADATA_HOLD_MS,
  CATALOG_PRICE_HOLD_MS,
  type CatalogOutcome,
  CatalogPriceHint,
  createCatalogSource,
} from '../../src/index.ts';
import { clock, product, scripted, searchReply, searchRequest, T0, ticket } from './fixtures.ts';

const body = searchReply([product('a', 'Crew Sock', [{ amount: 1899, available: true }])]);

function setup() {
  const c = clock();
  const { transport, sent } = scripted({ body });
  const source = createCatalogSource({ transport, now: c.now });
  let n = 0;
  const search = (extra: Record<string, unknown> = {}) =>
    source.search(searchRequest(c.now(), extra), ticket(c.now(), `run-${++n}`));
  return { c, sent, search };
}

function leadsOf(outcome: CatalogOutcome) {
  if (outcome.kind !== 'leads') throw new Error(`expected leads, got ${outcome.kind}`);
  return outcome.leads;
}

describe('the cache', () => {
  it('holds the lifetimes the terms allow', () => {
    expect(CATALOG_PRICE_HOLD_MS).toBe(10 * 60 * 1000);
    expect(CATALOG_METADATA_HOLD_MS).toBe(24 * 60 * 60 * 1000);
  });

  it('serves price and availability with no request up to exactly 10 minutes', async () => {
    const { c, sent, search } = setup();
    await search();
    c.set(T0 + CATALOG_PRICE_HOLD_MS);
    const outcome = await search();
    expect(outcome).toMatchObject({ kind: 'leads', servedFrom: 'cache' });
    expect(leadsOf(outcome)[0]?.price?.at(c.now())).toEqual({
      unverifiedMinor: 1899,
      currency: 'CAD',
      available: true,
    });
    expect(sent).toHaveLength(1);
  });

  it('drops price and availability 1 ms past 10 minutes and keeps the metadata, still with no request', async () => {
    const { c, sent, search } = setup();
    const first = leadsOf(await search());
    c.set(T0 + CATALOG_PRICE_HOLD_MS + 1);
    const outcome = await search();
    expect(outcome).toMatchObject({ kind: 'leads', servedFrom: 'cache' });
    const [lead] = leadsOf(outcome);
    expect(lead?.price).toBeNull();
    expect(lead?.title).toBe('Crew Sock');
    expect(lead?.outboundUrl).toBe(first[0]?.outboundUrl);
    // The hint the first answer handed out forgets its figures too.
    expect(first[0]?.price?.at(c.now())).toBeNull();
    expect(first[0]?.price?.at(T0)).toBeNull();
    expect(sent).toHaveLength(1);
  });

  it('serves the metadata up to exactly 24 hours and asks Shopify again 1 ms later', async () => {
    const { c, sent, search } = setup();
    await search();
    c.set(T0 + CATALOG_METADATA_HOLD_MS);
    expect(await search()).toMatchObject({ kind: 'leads', servedFrom: 'cache' });
    expect(sent).toHaveLength(1);
    c.set(T0 + CATALOG_METADATA_HOLD_MS + 1);
    const fresh = await search();
    expect(fresh).toMatchObject({ kind: 'leads', servedFrom: 'network' });
    expect(leadsOf(fresh)[0]?.price?.at(c.now())).not.toBeNull();
    expect(sent).toHaveLength(2);
  });

  it('keys on the whole request: another market, query, limit or language is another search', async () => {
    const { sent, search } = setup();
    await search();
    await search({ query: 'merino  wool socks' }); // the same query once whitespace is folded
    expect(sent).toHaveLength(1);
    await search({ market: { country: 'US', currency: 'USD', language: 'en-US' } });
    await search({ market: { country: 'CA', currency: 'CAD', language: 'fr-CA' } });
    await search({ limit: 10 });
    await search({ query: 'merino socks' });
    expect(sent).toHaveLength(5);
  });

  it('does not cache a failure', async () => {
    const c = clock();
    const { transport, sent } = scripted({ status: 503, body: '' }, { body });
    const source = createCatalogSource({ transport, now: c.now });
    expect(await source.search(searchRequest(c.now()), ticket(c.now(), 'a'))).toMatchObject({
      kind: 'failed',
    });
    expect(await source.search(searchRequest(c.now()), ticket(c.now(), 'b'))).toMatchObject({
      kind: 'leads',
      servedFrom: 'network',
    });
    expect(sent).toHaveLength(2);
  });

  it('a price hint on its own answers only within 10 minutes of its fetch', () => {
    const hint = new CatalogPriceHint(
      { unverifiedMinor: 500, currency: 'EUR', available: null },
      T0,
    );
    expect(hint.expiresAt).toBe(T0 + CATALOG_PRICE_HOLD_MS);
    expect(hint.at(T0 + CATALOG_PRICE_HOLD_MS)).not.toBeNull();
    expect(hint.at(T0 + CATALOG_PRICE_HOLD_MS + 1)).toBeNull();
    expect(hint.at(T0)).toBeNull();
  });
});
