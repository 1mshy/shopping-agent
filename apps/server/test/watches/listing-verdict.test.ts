// The listing view's deal verdict (S§5.5: per listing, within one currency) on a real temporary
// SQLite file. Found by the review of 2026-11-27: one USD observation 300 days old beside 40 days
// of CAD observations made `GET /listings/:id` refuse the whole verdict (`mixed_currency`).
// Today's verdict is judged on the listing's own currency; an observation in another currency is
// never priced into it.
import { buildObservationRecord } from '@agentic-dasher/core';
import { schema } from '@agentic-dasher/db';
import type { MinorUnitCurrency } from '@agentic-dasher/shared';
import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createWatchRoutes, createWatchService } from '../../src/watches/index.ts';
import { CA, Clock, insertListing, insertStore, readOf, TempDb } from '../sweep/harness.ts';

const DAY = 86_400_000;

interface ListingView {
  readonly verdict: {
    readonly label: string | null;
    readonly today: { readonly observationId: number; readonly price: unknown } | null;
    readonly daysOfHistory: number;
    readonly lowestRecorded: { readonly observationId: number; readonly price: unknown } | null;
    readonly median90d: unknown;
    readonly unjudged: readonly { readonly tier: string; readonly reason: string }[];
    readonly restsOn: readonly number[];
  } | null;
  readonly verdictRefusal: unknown;
}

let tmp: TempDb;
let clock: Clock;
let listingId: number;
let app: ReturnType<typeof createWatchRoutes>;

beforeEach(() => {
  tmp = new TempDb();
  clock = new Clock();
  listingId = insertListing(tmp.db, clock, {
    storeId: insertStore(tmp.db),
    currency: 'CAD',
  });
  app = createWatchRoutes({
    db: tmp.db,
    watches: createWatchService({ db: tmp.db, now: clock.now, market: () => CA }),
    refresh: () => ({ runId: 1, joined: false }),
    now: clock.now,
    marketCountry: () => 'CA',
  });
});
afterEach(() => tmp.dispose());

/** One observation of the listing, `daysAgo` before now, as the sweep would record it. */
function observe(currency: MinorUnitCurrency, daysAgo: number, sticker: number): number {
  const observedAt = new Date(clock.now() - daysAgo * DAY).toISOString();
  const record = buildObservationRecord({ ...readOf({ currency, sticker }), observedAt });
  if (!record.ok) throw new Error(JSON.stringify(record.refusal));
  return tmp.db.orm
    .insert(schema.priceObservation)
    .values({ ...record.value, listingId })
    .returning({ id: schema.priceObservation.id })
    .get().id;
}

/** 40 days of CAD reads, one a day, at three price levels (today at the lowest). */
function fortyDaysOfCad(): void {
  for (let i = 39; i >= 0; i--) observe('CAD', i, 5000 + (i % 3) * 100);
}

async function view(): Promise<ListingView> {
  const res = await app.request(`/listings/${listingId}`);
  expect(res.status).toBe(200);
  return (await res.json()) as ListingView;
}

describe('the listing verdict is judged in the listing’s own currency', () => {
  it('a USD observation from 300 days ago does not suppress or change today’s CAD verdict', async () => {
    fortyDaysOfCad();
    const cadOnly = await view();
    expect(cadOnly.verdictRefusal).toBeNull();
    expect(cadOnly.verdict).toMatchObject({ label: 'lowest_seen', daysOfHistory: 39 });

    observe('USD', 300, 9000);
    const withUsd = await view();
    expect(withUsd.verdictRefusal).toBeNull();
    expect(withUsd.verdict).toEqual(cadOnly.verdict);
  });

  it('a USD observation inside the window is never priced into the verdict: its time counts for nothing', async () => {
    fortyDaysOfCad();
    const usd = observe('USD', 10.5, 1000);
    const v = await view();
    expect(v.verdictRefusal).toBeNull();
    expect(v.verdict?.label).toBe('lowest_seen');
    expect(v.verdict?.today?.price).toEqual({ amountMinor: 5000, currency: 'CAD' });
    expect(v.verdict?.lowestRecorded?.price).toEqual({ amountMinor: 5000, currency: 'CAD' });
    expect(v.verdict?.median90d).toMatchObject({ currency: 'CAD' });
    expect(v.verdict?.restsOn).not.toContain(usd);
    // The half day the store showed USD is not time under the CAD price before it: 39 days of
    // CAD reads less that half day is 38 whole days.
    expect(v.verdict?.daysOfHistory).toBe(38);
  });

  it('when the newest priced read is in another currency the verdict is refused as mixed_currency, naming it', async () => {
    // Review of PR 49: judging it as "no current price" hid that the store now bills in another
    // currency; the refusal says so.
    fortyDaysOfCad();
    clock.advance(30 * 60_000);
    const usd = observe('USD', 0, 9000);
    const v = await view();
    expect(v.verdict).toBeNull();
    expect(v.verdictRefusal).toMatchObject({ code: 'mixed_currency' });
    expect((v.verdictRefusal as { detail: string }).detail).toContain(`observation ${usd}`);
    expect((v.verdictRefusal as { detail: string }).detail).toContain('USD');
  });

  it('with no listing currency recorded, reads in two currencies are refused, never filtered', async () => {
    // The verdict's currency is then the newest priced read's; an older read in another
    // currency is not dropped silently (as before PR 49).
    tmp.db.orm
      .update(schema.listing)
      .set({ currency: 'unknown' })
      .where(eq(schema.listing.id, listingId))
      .run();
    observe('USD', 300, 9000);
    fortyDaysOfCad();
    const v = await view();
    expect(v.verdict).toBeNull();
    expect(v.verdictRefusal).toMatchObject({ code: 'mixed_currency' });
  });
});
