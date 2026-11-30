// A watch's variant (S§5.2 "Variant coupling", S§5.12): what intake stores of a pasted link, which
// variant the listing view says it tracks and how it was chosen, and the person's switch to
// another variant the last read saw. A real temporary SQLite file; no network anywhere.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  type Database,
  ensureDefaultProfile,
  migrate,
  openDatabase,
  schema,
} from '@agentic-dasher/db';
import type {
  VariantsSeen,
  WatchDetail,
  WatchListingView,
  WatchView,
} from '@agentic-dasher/shared';
import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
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
let due: number;
let app: ReturnType<typeof createWatchRoutes>;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'dasher-variant-'));
  db = openDatabase(join(dir, 'agentic-dasher.db'));
  migrate(db);
  ensureDefaultProfile(db);
  due = 0;
  const service = createWatchService({
    db,
    now: () => T0,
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
      variantPin: { by: 'default', selector: { sku: 'A1' }, label: 'A1 mini' },
      variantsSeen: SEEN,
    })
    .where(eq(schema.listing.urlCanonical, url))
    .run();
}

describe('intake stores only what selects a variant', () => {
  it('a plain link stores no options and no selector', async () => {
    await watchOf(PAGE);
    expect(listingOf(PAGE)).toMatchObject({ variantPin: null, variantsSeen: null });
    expect(listingOf(PAGE)?.variant).toEqual({});
  });

  it("a link's variant id and SKU are its selector; other parameters are not options", async () => {
    const url = `${PAGE}?_pos=1&color=Red&sku=A1-SKU&srsltid=abc&variant=42`;
    await watchOf(`${PAGE}?variant=42&sku=A1-SKU&color=Red&srsltid=abc&_pos=1&utm_source=x`);
    expect(listingOf(url)?.variant).toEqual({});
    expect(listingOf(url)?.variantPin).toEqual({
      by: 'link',
      selector: { variantId: '42', sku: 'A1-SKU' },
      label: '42',
    });
  });

  it('`id`, `pid` and a parameter with two values select nothing at intake', async () => {
    for (const query of ['?id=7', '?pid=7', '?variant=1&variant=2']) {
      await watchOf(`${PAGE}${query}`);
      expect(listingOf(`${PAGE}${query}`)?.variant).toEqual({});
      expect(listingOf(`${PAGE}${query}`)?.variantPin).toBeNull();
    }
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
    expect(view).toMatchObject({ url: address, role: 'tracked', addedBy: 'user' });
    expect(view.variant).toEqual({
      label: 'A1 mini Combo',
      chosenBy: 'person',
      choices: [{ key: 'sku:A1', label: 'A1 mini' }],
      seenAt: SEEN.observedAt,
    });
    expect(listingOf(address)).toMatchObject({
      variant: {},
      variantPin: { by: 'person', selector: { sku: 'COMBO' }, label: 'A1 mini Combo' },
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

  it('switching back follows the listing already made for that variant again', async () => {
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
    expect(a1.url).toBe(`${PAGE}#variant=sku%3AA1`);
    const again = await call('POST', `/watches/${w.id}/listings/${a1.listingId}/variant`, {
      key: 'sku:COMBO',
    });
    expect((again.json.listing as WatchListingView).listingId).toBe(combo.listingId);
    expect(db.orm.select().from(schema.listing).all()).toHaveLength(3);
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
