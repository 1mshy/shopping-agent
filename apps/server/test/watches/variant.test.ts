// A watch's variant (S§5.2 "Variant coupling", S§5.12): what intake stores of a pasted link, which
// variant the listing view says it tracks and how it was chosen, and the person's switch to
// another variant the last read saw. A real temporary SQLite file; no network anywhere.
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  type Database,
  ensureDefaultProfile,
  migrate,
  openDatabase,
  schema,
} from '@agentic-dasher/db';
import type { PageResult } from '@agentic-dasher/fetch';
import type {
  VariantsSeen,
  WatchDetail,
  WatchListingView,
  WatchView,
} from '@agentic-dasher/shared';
import {
  type EndpointReader,
  type ReaderContext,
  readListing,
  shopifyReader,
} from '@agentic-dasher/sources';
import { and, eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { CODE_ONLY_VERSIONS, identityOf } from '../../src/sweep/identity.ts';
import { selectorOf } from '../../src/sweep/rows.ts';
import {
  createWatchRoutes,
  createWatchService,
  type UserMarketSetting,
} from '../../src/watches/index.ts';

const T0 = Date.parse('2026-11-29T09:00:00.000Z');
const CA: UserMarketSetting = { country: 'CA', currency: 'CAD', language: 'en' };
const PAGE = 'https://ca.store.example.com/products/a1-mini';

let dir: string;
let db: Database;
let nowMs: number;
let due: number;
let app: ReturnType<typeof createWatchRoutes>;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'dasher-variant-'));
  db = openDatabase(join(dir, 'agentic-dasher.db'));
  migrate(db);
  ensureDefaultProfile(db);
  due = 0;
  nowMs = T0;
  const service = createWatchService({
    db,
    now: () => nowMs,
    market: () => CA,
    onListingsDue: () => {
      due++;
    },
  });
  app = createWatchRoutes({ db, watches: service, refresh: () => ({ runId: 1, joined: false }) });
});

afterEach(() => {
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

async function call(method: string, path: string, body?: unknown) {
  const res = await app.request(path, {
    method,
    headers: { 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return { status: res.status, json: (await res.json()) as Record<string, unknown> };
}

async function watchOf(input: string): Promise<WatchView> {
  return (await call('POST', '/watches', { input })).json.watch as WatchView;
}

function listingOf(url: string) {
  return db.orm.select().from(schema.listing).where(eq(schema.listing.urlCanonical, url)).get();
}

const SEEN: VariantsSeen = {
  observedAt: '2026-11-29T09:05:00.000Z',
  chosen: 'sku:A1',
  seen: [
    { key: 'sku:A1', label: 'A1 mini', selector: { sku: 'A1' } },
    { key: 'sku:COMBO', label: 'A1 mini Combo', selector: { sku: 'COMBO' } },
  ],
};

/** What the sweep writes after the first read took A1 mini by default. */
function pinnedByDefault(url: string): void {
  db.orm
    .update(schema.listing)
    .set({
      variantPin: { by: 'default', key: 'sku:A1', selector: { sku: 'A1' }, label: 'A1 mini' },
      variantsSeen: SEEN,
    })
    .where(eq(schema.listing.urlCanonical, url))
    .run();
}

/** One page answer for every request the ladder makes. */
function answering(
  body: string,
  finalUrl: string,
  extra: { readonly setCookies?: readonly string[] } = {},
): ReaderContext {
  const result: PageResult = {
    outcome: { kind: 'ok', rung: 'http' },
    response: {
      status: 200,
      finalUrl,
      headers: { 'content-type': 'text/html' },
      setCookies: [],
      contentType: 'text/html',
      body: new TextEncoder().encode(body),
      text: body,
      ...extra,
    },
  };
  return { get: async () => result, now: () => T0 };
}

/** The read the sweep would make of the listing intake stored for `url`. */
async function readStored(
  url: string,
  context: ReaderContext,
  readers: readonly EndpointReader[] = [],
) {
  const row = listingOf(url);
  if (row === undefined) throw new Error(`no listing for ${url}`);
  return readListing(
    { url: row.urlCanonical, market: CA, store: null, variant: selectorOf(row) },
    readers,
    context,
  );
}

const ld = (value: object) =>
  `<html><head><script type="application/ld+json">${JSON.stringify(value)}</script></head></html>`;

describe('intake stores only what selects a variant', () => {
  it('a plain link stores no options and no selector', async () => {
    await watchOf(PAGE);
    expect(listingOf(PAGE)).toMatchObject({ variantPin: null, variantsSeen: null });
    expect(listingOf(PAGE)?.variant).toEqual({});
  });

  it('variant-naming and tracking parameters are no options; any other parameter is one', async () => {
    const url = `${PAGE}?_pos=1&color=Red&sku=A1-SKU&srsltid=abc&variant=42`;
    await watchOf(`${PAGE}?variant=42&sku=A1-SKU&color=Red&srsltid=abc&_pos=1&utm_source=x`);
    expect(listingOf(url)?.variant).toEqual({ color: 'Red' });
    expect(listingOf(url)?.variantPin).toBeNull();
    for (const query of ['?id=7', '?pid=7', '?variant=1&variant=2']) {
      await watchOf(`${PAGE}${query}`);
      expect(listingOf(`${PAGE}${query}`)?.variant).toEqual({});
      expect(listingOf(`${PAGE}${query}`)?.variantPin).toBeNull();
    }
  });

  it('no tracking parameter is an option: the shared list (core) and its click ids', async () => {
    const query = '?_gl=a&_v=1&color=Red&gad_source=1&gclsrc=aw&scm=s&spm=p&ttclid=t&twclid=w';
    await watchOf(`${PAGE}${query}`);
    expect(listingOf(`${PAGE}${query}`)?.variant).toEqual({ color: 'Red' });
  });

  it('a link copied from Walmart reads its product: what Walmart adds to it is no option', async () => {
    // The names are those of a real link (evals/review/predecessor) and of links on saved pages,
    // put on the fixture's product.
    const page = readFileSync(
      new URL(
        '../../../../packages/sources/test/structured/fixtures/walmartca-wh1000xm5.html',
        import.meta.url,
      ),
      'utf8',
    );
    const product =
      'https://www.walmart.ca/en/ip/Sony-WH-1000XM5-Wireless-headphones-with-top-noise-canceling-clear-calls-Auto-NC-Optimizer-and-Alexa-voice-control/2P9FP9H47OOW';
    const older =
      'athancid=null&athbdg=L1400&athcgid=null&athcpid=2P9FP9H47OOW&athena=true&athguid=JrdsN0CmVVuTNV3j8im4415qetoi9Jarzl1H&athieid=v0&athpgid=ContentPage&athstid=CS020&athznid=ItemCarousel_e4c82ac3-fb47-40c2-bdc7-b89b37f2f591_items';
    const newer =
      'athAsset=eyJhdGhjcGlkIjoiMlA5RlA5SDQ3T09XIiwiYXRoc3RpZCI6IkNTMDIwIn0%3D&athbdg=L1300&athena=true';
    for (const query of [older, newer, 'adsRedirect=true']) {
      const url = `${product}?${query}`;
      await watchOf(url);
      const result = await readStored(url, answering(page, url));
      expect(result.kind === 'read' ? result.read.sticker : result.reason, query).toBe(34895);
      expect(listingOf(url)?.variant).toEqual({});
    }
    // What picks the condition, the seller or the offer is kept, as it was.
    const used = `${product}?athena=true&conditionGroupCode=2&selectedOfferId=A&selectedSellerId=B`;
    await watchOf(used);
    expect(listingOf(used)?.variant).toEqual({
      conditionGroupCode: '2',
      selectedOfferId: 'A',
      selectedSellerId: 'B',
    });
  });

  it("a listing stored with such options keeps its row and its person's verdict", async () => {
    const url = `${PAGE}?athbdg=L1400&athena=true`;
    const first = await watchOf(url);
    // What intake stored before these names were in the list, and a title a read gave it.
    const stored = { athbdg: 'L1400', athena: 'true' };
    db.orm.update(schema.listing).set({ variant: stored, title: 'Widget' }).run();
    const id = listingOf(url)?.id;
    await call('POST', `/watches/${first.id}/listings/${id}/wrong-match`, {});
    await call('DELETE', `/watches/${first.id}`);
    // The same link pasted again is the same listing, with the verdict the person gave it.
    const again = await watchOf(url);
    expect(again.id).not.toBe(first.id);
    const listings = db.orm.select().from(schema.listing).all();
    expect(listings.map((l) => [l.id, l.variant])).toEqual([[id, stored]]);
    const watch = db.orm.select().from(schema.watch).where(eq(schema.watch.id, again.id)).get();
    const link = db.orm
      .select()
      .from(schema.watchListing)
      .where(eq(schema.watchListing.watchId, again.id))
      .get();
    const store = db.orm.select().from(schema.store).get();
    const listing = listings[0];
    if (!watch || !link || !listing || !store) throw new Error('rows missing');
    expect(
      identityOf(db, { watch, link, listing, store, versions: CODE_ONLY_VERSIONS }),
    ).toMatchObject({ confirmed: false, markedWrong: true });
    // And it reads: the row's options are not sent.
    const page = ld({
      '@type': 'Product',
      name: 'Widget',
      offers: { price: '9', priceCurrency: 'CAD' },
    });
    const result = await readStored(url, answering(page, url));
    expect(result.kind === 'read' && result.read.sticker).toBe(900);
  });

  it('a word that is tracking with one value only is an option with any other', async () => {
    const colours = ['Blue', 'Red'].map((color, i) => ({
      '@type': 'Product',
      sku: `T-${color}`,
      color,
      offers: { price: `${i + 1}0.00`, priceCurrency: 'CAD', availability: 'InStock' },
    }));
    const page = ld({
      '@type': 'ProductGroup',
      name: 'Tee',
      variesBy: 'https://schema.org/color',
      hasVariant: colours,
    });
    const outcome = async (value: string) => {
      const url = `${PAGE}?athena=${value}`;
      await watchOf(url);
      const result = await readStored(url, answering(page, url));
      return result.kind === 'read' ? result.read.sticker : result.reason;
    };
    // Walmart's: the plain product, the cheapest.
    expect(await outcome('true')).toBe(1000);
    // A choice under a name the page does not use: refused, never the cheapest in its place.
    expect(await outcome('Red')).toBe('variant_not_found');
  });

  it('a link with ?variant= selects at least what its URL selects: offers named only by SKU', async () => {
    const url = 'https://shop.example.ca/products/widget?variant=42';
    await watchOf(url);
    const page = ld({
      '@type': 'Product',
      name: 'Widget',
      offers: [
        { '@type': 'Offer', sku: '41', price: '10.00', priceCurrency: 'CAD' },
        { '@type': 'Offer', sku: '42', price: '20.00', priceCurrency: 'CAD' },
      ],
    });
    const result = await readStored(url, answering(page, url));
    expect(result.kind === 'read' && result.read.sticker).toBe(2000);
  });

  it('a link with ?color=Red reads the red variant (JSON-LD and Shopify)', async () => {
    const url = 'https://shop.example.ca/products/tee?color=Red';
    await watchOf(`${url}&srsltid=abc`);
    const stored = `${url}&srsltid=abc`;
    expect(listingOf(stored)?.variant).toEqual({ color: 'Red' });
    const group = ld({
      '@type': 'ProductGroup',
      name: 'Tee',
      variesBy: 'https://schema.org/color',
      hasVariant: [
        {
          '@type': 'Product',
          sku: 'T-B',
          color: 'Blue',
          offers: { price: '10.00', priceCurrency: 'CAD' },
        },
        {
          '@type': 'Product',
          sku: 'T-R',
          color: 'Red',
          offers: { price: '20.00', priceCurrency: 'CAD' },
        },
      ],
    });
    const jsonLd = await readStored(stored, answering(group, stored));
    expect(jsonLd.kind === 'read' && jsonLd.read.sticker).toBe(2000);
    const shop = 'https://shopify.example.ca/products/tee?color=Red';
    await watchOf(shop);
    const js = JSON.stringify({
      id: 1,
      title: 'Tee',
      handle: 'tee',
      options: [{ name: 'Color' }],
      variants: [
        { id: 11, title: 'Blue', option1: 'Blue', available: true, price: 1000 },
        { id: 12, title: 'Red', option1: 'Red', available: true, price: 2000 },
      ],
    });
    const shopify = await readStored(
      shop,
      answering(js, 'https://shopify.example.ca/products/tee.js', {
        setCookies: ['cart_currency=CAD; path=/'],
      }),
      [shopifyReader],
    );
    expect(shopify.kind === 'read' && shopify.read.sticker).toBe(2000);
  });
});

describe('the listing view names the variant tracked', () => {
  it('says the variant was picked by default, and offers the others seen', async () => {
    const w = await watchOf(PAGE);
    pinnedByDefault(PAGE);
    const detail = (await call('GET', `/watches/${w.id}`)).json as unknown as WatchDetail;
    expect(detail.listings[0]?.variant).toEqual({
      label: 'A1 mini',
      chosenBy: 'default',
      choices: [{ key: 'sku:COMBO', label: 'A1 mini Combo' }],
      seenAt: '2026-11-29T09:05:00.000Z',
    });
  });

  it('a link that names its variant shows the name the read gave it', async () => {
    const url = `${PAGE}?variant=42`;
    const w = await watchOf(url);
    db.orm
      .update(schema.listing)
      .set({
        variantsSeen: {
          observedAt: SEEN.observedAt,
          chosen: 'id:42',
          seen: [
            { key: 'id:41', label: 'A1 mini', selector: { variantId: '41' } },
            { key: 'id:42', label: 'A1 mini Combo', selector: { variantId: '42' } },
          ],
        },
      })
      .where(eq(schema.listing.urlCanonical, url))
      .run();
    const detail = (await call('GET', `/watches/${w.id}`)).json as unknown as WatchDetail;
    expect(detail.listings[0]?.variant).toMatchObject({
      label: 'A1 mini Combo',
      chosenBy: 'link',
      choices: [{ key: 'id:41', label: 'A1 mini' }],
    });
  });

  it('a listing with no pin and no variants seen shows none', async () => {
    const w = await watchOf(PAGE);
    const detail = (await call('GET', `/watches/${w.id}`)).json as unknown as WatchDetail;
    expect(detail.listings[0]?.variant).toBeNull();
  });

  it('a pin is matched to the variants seen by key, whatever fields its selector carries', async () => {
    const w = await watchOf(PAGE);
    db.orm
      .update(schema.listing)
      .set({
        variantPin: {
          by: 'person',
          key: 'id:42',
          selector: { variantId: '42', sku: 'X' },
          label: 'A1 mini Combo',
        },
        variantsSeen: {
          observedAt: SEEN.observedAt,
          chosen: null,
          seen: [
            { key: 'id:41', label: 'A1 mini', selector: { variantId: '41' } },
            { key: 'id:42', label: 'A1 mini Combo', selector: { variantId: '42' } },
          ],
        },
      })
      .where(eq(schema.listing.urlCanonical, PAGE))
      .run();
    const detail = (await call('GET', `/watches/${w.id}`)).json as unknown as WatchDetail;
    expect(detail.listings[0]?.variant).toMatchObject({
      label: 'A1 mini Combo',
      choices: [{ key: 'id:41', label: 'A1 mini' }],
    });
    const id = listingOf(PAGE)?.id;
    const r = await call('POST', `/watches/${w.id}/listings/${id}/variant`, { key: 'id:42' });
    expect(r.status).toBe(400);
  });
});

describe('switching to another variant', () => {
  it('follows a new listing pinned to the chosen variant and stops following the old one', async () => {
    const w = await watchOf(PAGE);
    pinnedByDefault(PAGE);
    const old = listingOf(PAGE);
    const before = due;
    const r = await call('POST', `/watches/${w.id}/listings/${old?.id}/variant`, {
      key: 'sku:COMBO',
    });
    expect(r.status).toBe(200);
    const view = r.json.listing as WatchListingView;
    const address = `${PAGE}#variant=sku%3ACOMBO`;
    // The link shown is the page itself: the address is only the listing's own key.
    expect(view).toMatchObject({ url: PAGE, role: 'tracked', addedBy: 'user' });
    expect(view.variant).toEqual({
      label: 'A1 mini Combo',
      chosenBy: 'person',
      choices: [{ key: 'sku:A1', label: 'A1 mini' }],
      seenAt: SEEN.observedAt,
    });
    expect(listingOf(address)).toMatchObject({
      variant: {},
      variantPin: {
        by: 'person',
        key: 'sku:COMBO',
        selector: { sku: 'COMBO' },
        label: 'A1 mini Combo',
      },
      currency: 'unknown',
    });
    // The old listing keeps its pin and its history, and is no longer followed by this watch.
    expect(listingOf(PAGE)?.variantPin).toEqual(old?.variantPin);
    const links = db.orm.select().from(schema.watchListing).all();
    expect(links.map((l) => [l.listingId, l.role, l.addedBy])).toEqual([
      [old?.id, 'excluded', 'user'],
      [view.listingId, 'tracked', 'user'],
    ]);
    const check = db.orm
      .select()
      .from(schema.listingCheck)
      .where(eq(schema.listingCheck.listingId, view.listingId))
      .get();
    expect(check?.nextCheckAt).toBe('2026-11-29T09:00:00.000Z');
    expect(due).toBe(before + 1);
  });

  it('switching back to the variant the original listing tracks follows that listing again', async () => {
    const w = await watchOf(PAGE);
    pinnedByDefault(PAGE);
    const old = listingOf(PAGE);
    const first = await call('POST', `/watches/${w.id}/listings/${old?.id}/variant`, {
      key: 'sku:COMBO',
    });
    const combo = first.json.listing as WatchListingView;
    const back = await call('POST', `/watches/${w.id}/listings/${combo.listingId}/variant`, {
      key: 'sku:A1',
    });
    expect(back.status).toBe(200);
    const a1 = back.json.listing as WatchListingView;
    expect(a1).toMatchObject({ listingId: old?.id, url: PAGE, role: 'tracked' });
    const again = await call('POST', `/watches/${w.id}/listings/${a1.listingId}/variant`, {
      key: 'sku:COMBO',
    });
    expect((again.json.listing as WatchListingView).listingId).toBe(combo.listingId);
    expect(db.orm.select().from(schema.listing).all()).toHaveLength(2);
    const roles = db.orm.select().from(schema.watchListing).all();
    expect(roles.map((l) => [l.listingId, l.role])).toEqual([
      [old?.id, 'excluded'],
      [combo.listingId, 'tracked'],
    ]);
  });

  it('a switch tracks the chosen listing from the instant of the switch (migration 0014)', async () => {
    const w = await watchOf(PAGE);
    pinnedByDefault(PAGE);
    const old = listingOf(PAGE);
    const since = () =>
      db.orm
        .select()
        .from(schema.watchListing)
        .all()
        .map((l) => [l.listingId, l.role, l.trackedSince]);
    expect(since()).toEqual([[old?.id, 'tracked', '2026-11-29T09:00:00.000Z']]);
    nowMs = T0 + 3_600_000;
    const first = await call('POST', `/watches/${w.id}/listings/${old?.id}/variant`, {
      key: 'sku:COMBO',
    });
    const combo = first.json.listing as WatchListingView;
    // The new listing's row is tracked from now; the old one, excluded, keeps its instant.
    expect(since()).toEqual([
      [old?.id, 'excluded', '2026-11-29T09:00:00.000Z'],
      [combo.listingId, 'tracked', '2026-11-29T10:00:00.000Z'],
    ]);
    nowMs = T0 + 2 * 3_600_000;
    await call('POST', `/watches/${w.id}/listings/${combo.listingId}/variant`, { key: 'sku:A1' });
    // Back to tracked from excluded: the instant of that change.
    expect(since()).toEqual([
      [old?.id, 'tracked', '2026-11-29T11:00:00.000Z'],
      [combo.listingId, 'excluded', '2026-11-29T10:00:00.000Z'],
    ]);
  });

  it('a switch from an excluded row to a listing the watch already tracks keeps its instant', async () => {
    const w = await watchOf(PAGE);
    pinnedByDefault(PAGE);
    const old = listingOf(PAGE);
    nowMs = T0 + 3_600_000;
    const first = await call('POST', `/watches/${w.id}/listings/${old?.id}/variant`, {
      key: 'sku:COMBO',
    });
    const combo = first.json.listing as WatchListingView;
    // At 12:00, the same switch asked of the old (now excluded) row: its target is tracked already.
    nowMs = T0 + 3 * 3_600_000;
    const again = await call('POST', `/watches/${w.id}/listings/${old?.id}/variant`, {
      key: 'sku:COMBO',
    });
    expect(again.status).toBe(200);
    expect((again.json.listing as WatchListingView).listingId).toBe(combo.listingId);
    expect(
      db.orm
        .select()
        .from(schema.watchListing)
        .all()
        .map((l) => [l.listingId, l.role, l.trackedSince]),
    ).toEqual([
      [old?.id, 'excluded', '2026-11-29T09:00:00.000Z'],
      [combo.listingId, 'tracked', '2026-11-29T10:00:00.000Z'],
    ]);
  });

  it('switching back to the variant a link named follows the original listing again', async () => {
    const url = `${PAGE}?variant=42`;
    const w = await watchOf(url);
    db.orm
      .update(schema.listing)
      .set({
        variantsSeen: {
          observedAt: SEEN.observedAt,
          chosen: 'id:42',
          seen: [
            { key: 'id:42', label: 'A1 mini', selector: { variantId: '42' } },
            { key: 'id:43', label: 'A1 mini Combo', selector: { variantId: '43' } },
          ],
        },
      })
      .where(eq(schema.listing.urlCanonical, url))
      .run();
    const original = listingOf(url);
    const away = await call('POST', `/watches/${w.id}/listings/${original?.id}/variant`, {
      key: 'id:43',
    });
    const combo = away.json.listing as WatchListingView;
    const back = await call('POST', `/watches/${w.id}/listings/${combo.listingId}/variant`, {
      key: 'id:42',
    });
    expect(back.status).toBe(200);
    expect(back.json.listing).toMatchObject({ listingId: original?.id, url, role: 'tracked' });
    expect(db.orm.select().from(schema.listing).all()).toHaveLength(2);
  });

  it("a person's verdict on one variant's listing is not another variant's", async () => {
    const w = await watchOf(PAGE);
    pinnedByDefault(PAGE);
    const old = listingOf(PAGE);
    const r = await call('POST', `/watches/${w.id}/listings/${old?.id}/variant`, {
      key: 'sku:COMBO',
    });
    const combo = r.json.listing as WatchListingView;
    // After their first reads both listings carry the product's title (Shopify gives one title).
    db.orm.update(schema.listing).set({ title: 'Bambu Lab A1 mini' }).run();
    // "Wrong match" on the A1 mini listing the watch no longer follows.
    expect(
      (await call('POST', `/watches/${w.id}/listings/${old?.id}/wrong-match`, {})).status,
    ).toBe(200);
    const watch = db.orm.select().from(schema.watch).where(eq(schema.watch.id, w.id)).get();
    const link = db.orm
      .select()
      .from(schema.watchListing)
      .where(
        and(
          eq(schema.watchListing.watchId, w.id),
          eq(schema.watchListing.listingId, combo.listingId),
        ),
      )
      .get();
    const listing = db.orm
      .select()
      .from(schema.listing)
      .where(eq(schema.listing.id, combo.listingId))
      .get();
    const store = db.orm.select().from(schema.store).get();
    if (!watch || !link || !listing || !store) throw new Error('rows missing');
    expect(
      identityOf(db, { watch, link, listing, store, versions: CODE_ONLY_VERSIONS }),
    ).toMatchObject({ confirmed: true, markedWrong: false });
  });

  it('refuses a variant the last read did not see, the one already tracked, and an archived watch', async () => {
    const w = await watchOf(PAGE);
    const id = listingOf(PAGE)?.id;
    expect(
      (await call('POST', `/watches/${w.id}/listings/${id}/variant`, { key: 'sku:A1' })).status,
    ).toBe(404);
    pinnedByDefault(PAGE);
    expect(
      (await call('POST', `/watches/${w.id}/listings/${id}/variant`, { key: 'sku:NOPE' })).status,
    ).toBe(404);
    expect(
      (await call('POST', `/watches/${w.id}/listings/${id}/variant`, { key: 'sku:A1' })).status,
    ).toBe(400);
    expect((await call('POST', `/watches/${w.id}/listings/${id}/variant`, {})).status).toBe(400);
    await call('DELETE', `/watches/${w.id}`);
    expect(
      (await call('POST', `/watches/${w.id}/listings/${id}/variant`, { key: 'sku:COMBO' })).status,
    ).toBe(409);
  });

  it('the listing actions still answer under the same path', async () => {
    const w = await watchOf(PAGE);
    const id = listingOf(PAGE)?.id;
    const r = await call('POST', `/watches/${w.id}/listings/${id}/exclude`, {});
    expect(r.status).toBe(200);
    expect((r.json.listing as WatchListingView).role).toBe('excluded');
  });
});
