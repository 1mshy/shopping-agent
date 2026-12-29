// Shopify's caching limits (lab/catalog/SOURCES.md §5): price and availability at most 10 minutes,
// other metadata at most 24 hours. Checked at both edges of each lifetime with an injected clock,
// on the source's own monotonic clock: no caller passes a time, and the wall clock moving does not
// move the holds.
import { describe, expect, it } from 'vitest';
import { createCatalogCache } from '../../src/catalog/cache.ts';
import { noDrops } from '../../src/catalog/wire.ts';
import {
  CATALOG_METADATA_HOLD_MS,
  CATALOG_PRICE_HOLD_MS,
  type CatalogLead,
  type CatalogOutcome,
  CatalogPriceHint,
} from '../../src/index.ts';
import {
  catalog,
  clock,
  LINK_A,
  product,
  scripted,
  searchReply,
  searchRequest,
  T0,
} from './fixtures.ts';

const body = searchReply([
  product('a', 'Crew Sock', [{ amount: 1899, available: true, url: LINK_A }]),
]);

function setup() {
  const c = clock();
  const { door, sent } = scripted({ body });
  const { source, once } = catalog(door, c);
  return { c, sent, search: once, source };
}

function leadsOf(outcome: CatalogOutcome) {
  if (outcome.kind !== 'leads') throw new Error(`expected leads, got ${outcome.kind}`);
  return outcome.leads;
}

describe('the outbound link of a lead, by its opaque id', () => {
  it('is the attributed link byte for byte while the 24-hour hold lasts, and null after', async () => {
    const { c, search, source } = setup();
    const [lead] = leadsOf(await search());
    if (!lead) throw new Error('expected a lead');
    expect(lead.id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
    expect(source.outboundLink(lead.id)).toBe(LINK_A);
    c.set(T0 + CATALOG_METADATA_HOLD_MS);
    expect(source.outboundLink(lead.id)).toBe(LINK_A);
    c.set(T0 + CATALOG_METADATA_HOLD_MS + 1);
    expect(source.outboundLink(lead.id)).toBeNull();
  });

  it('keeps the id of a lead served again from the cache, and knows no other id', async () => {
    const { c, search, source } = setup();
    const [first] = leadsOf(await search());
    c.set(T0 + CATALOG_PRICE_HOLD_MS + 1);
    const [again] = leadsOf(await search());
    expect(again?.id).toBe(first?.id);
    expect(again?.price).toBeNull();
    expect(source.outboundLink(again?.id ?? '')).toBe(LINK_A);
    expect(source.outboundLink('00000000-0000-4000-8000-000000000000')).toBeNull();
    expect(source.outboundLink(LINK_A)).toBeNull();
  });

  it('is gone after 24 hours of elapsed time even if the wall clock was set back', async () => {
    const { c, search, source } = setup();
    const [lead] = leadsOf(await search());
    c.set(T0 + CATALOG_METADATA_HOLD_MS + 1);
    c.setWall(T0);
    expect(source.outboundLink(lead?.id ?? '')).toBeNull();
  });
});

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
    expect(leadsOf(outcome)[0]?.price?.at()).toEqual({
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
    expect(first[0]?.price?.at()).toBeNull();
    expect(sent).toHaveLength(1);
  });

  it('forgets a handed-out price after 10 minutes whatever time anyone passes', async () => {
    const { c, search } = setup();
    const [lead] = leadsOf(await search());
    c.set(T0 + 60 * 60 * 1000);
    const at = lead?.price?.at as unknown as (now: number) => unknown;
    // A stale time passed to `at` is ignored: the hint reads the source's clock.
    expect(at.call(lead?.price, lead?.fetchedAt ?? T0)).toBeNull();
    expect(lead?.price?.at()).toBeNull();
  });

  it('does not extend the price hold or the cache when the wall clock is set back', async () => {
    const { c, sent, search } = setup();
    const [first] = leadsOf(await search());
    // 30 minutes pass, but the wall clock was set back an hour: it reads 30 minutes before T0.
    c.set(T0 + 30 * 60 * 1000);
    c.setWall(T0 - 30 * 60 * 1000);
    expect(first?.price?.at()).toBeNull();
    const again = await search();
    expect(again).toMatchObject({ kind: 'leads', servedFrom: 'cache' });
    expect(leadsOf(again)[0]?.price).toBeNull();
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
    expect(leadsOf(fresh)[0]?.price?.at()).not.toBeNull();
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
    const { door, sent } = scripted({ status: 503, body: '' }, { body });
    const { source, ticket } = catalog(door, c);
    expect(await source.search(searchRequest(c.now()), ticket())).toMatchObject({
      kind: 'failed',
    });
    expect(await source.search(searchRequest(c.now()), ticket())).toMatchObject({
      kind: 'leads',
      servedFrom: 'network',
    });
    expect(sent).toHaveLength(2);
  });

  it('stores a frozen copy of the array it is given, whoever calls it', () => {
    const c = clock();
    const cache = createCatalogCache(c.monotonic);
    const lead = { withoutPrice: () => lead } as unknown as CatalogLead;
    const given: CatalogLead[] = [lead];
    cache.set('k', given, noDrops(), { products: 1, total: null });
    given.push(lead);
    given.length = 0;
    const held = cache.get('k');
    expect(held?.leads).toHaveLength(1);
    expect(Object.isFrozen(held?.leads)).toBe(true);
    expect(Object.isFrozen(given)).toBe(false);
    c.set(T0 + CATALOG_PRICE_HOLD_MS + 1);
    expect(Object.isFrozen(cache.get('k')?.leads)).toBe(true);
  });

  it('hands out frozen leads arrays: no caller can change what another is served', async () => {
    const { sent, search } = setup();
    const first = await search();
    const leads = leadsOf(first) as unknown[];
    expect(Object.isFrozen(leads)).toBe(true);
    expect(() => {
      leads.length = 0;
    }).toThrow(TypeError);
    const second = await search();
    expect(second).toMatchObject({ kind: 'leads', servedFrom: 'cache', coverage: { leads: 1 } });
    const cached = leadsOf(second) as unknown[];
    expect(Object.isFrozen(cached)).toBe(true);
    expect(() => cached.push('x')).toThrow(TypeError);
    expect(leadsOf(await search())).toHaveLength(1);
    expect(sent).toHaveLength(1);
  });

  it('a price hint on its own answers only within 10 minutes of its making, on its clock', () => {
    const c = clock();
    const hint = new CatalogPriceHint(
      { unverifiedMinor: 500, currency: 'EUR', available: null },
      T0,
      c.monotonic,
    );
    expect(hint.fetchedAt).toBe(T0);
    expect(hint.expiresAt).toBe(T0 + CATALOG_PRICE_HOLD_MS);
    c.set(T0 + CATALOG_PRICE_HOLD_MS);
    expect(hint.at()).not.toBeNull();
    c.set(T0 + CATALOG_PRICE_HOLD_MS + 1);
    expect(hint.at()).toBeNull();
    c.set(T0);
    expect(hint.at()).toBeNull();
  });
});
