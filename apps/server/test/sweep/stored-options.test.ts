// The options a read sends for a listing (S§5.2 "Pinned at the first read"). Intake once stored a
// link's tracking parameters as options of the variant, which no page can answer: such a listing is
// read without them, its row left as it is. An option that can pick a variant is always sent.
import { readFileSync } from 'node:fs';
import { schema } from '@agentic-dasher/db';
import type { Fetcher, FetcherResult } from '@agentic-dasher/fetch';
import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { readHints, storefrontOf } from '../../src/search/store.ts';
import { checkListing } from '../../src/sweep/index.ts';
import { selectorOf } from '../../src/sweep/rows.ts';
import {
  Clock,
  depsOf,
  follow,
  insertListing,
  insertStore,
  insertWatch,
  listingRow,
  observationsOf,
  Script,
  TempDb,
} from './harness.ts';

const HOST = 'www.walmart.ca';
const PAGE = `https://${HOST}/en/ip/Sony-WH-1000XM5-Wireless-headphones-with-top-noise-canceling-clear-calls-Auto-NC-Optimizer-and-Alexa-voice-control/2P9FP9H47OOW`;
const HTML = readFileSync(
  new URL(
    '../../../../packages/sources/test/structured/fixtures/walmartca-wh1000xm5.html',
    import.meta.url,
  ),
  'utf8',
);

const fetcher: Fetcher = {
  get: async (request): Promise<FetcherResult> => ({
    outcome: { kind: 'ok', rung: request.rung },
    response: {
      status: 200,
      finalUrl: request.url,
      headers: { 'content-type': 'text/html; charset=utf-8' },
      setCookies: [],
      contentType: 'text/html; charset=utf-8',
      body: new TextEncoder().encode(HTML),
      text: HTML,
    },
    robots: null,
    closedUntil: null,
  }),
};

let tmp: TempDb;
let clock: Clock;
beforeEach(() => {
  tmp = new TempDb();
  clock = new Clock();
});
afterEach(() => tmp.dispose());

/** A followed listing whose row holds these options, as an earlier intake left it. */
function stored(url: string, variant: Record<string, string>): number {
  const storeId = insertStore(tmp.db, { host: HOST, platform: 'unknown' });
  const { marketPrefix } = storefrontOf(url);
  tmp.db.orm.update(schema.store).set({ marketPrefix }).where(eq(schema.store.id, storeId)).run();
  const id = insertListing(tmp.db, clock, { storeId, url });
  tmp.db.orm.update(schema.listing).set({ variant }).where(eq(schema.listing.id, id)).run();
  follow(tmp.db, insertWatch(tmp.db, clock), id);
  return id;
}

async function sweep(id: number) {
  const deps = { ...depsOf(tmp, clock, new Script().read), fetcher };
  const { readListing: _scripted, endpointReaders: _none, ...real } = deps;
  return (await checkListing(real, id)).outcome.kind;
}

describe('a listing stored with the tracking parameters of its link as options', () => {
  const url = `${PAGE}?athbdg=L1400&athena=true`;
  const options = { athbdg: 'L1400', athena: 'true' };

  it('reads at the next sweep, its row left as it was', async () => {
    const id = stored(url, options);
    expect(await sweep(id)).toBe('read');
    expect(observationsOf(tmp.db, id).map((o) => o.sticker)).toEqual([34_895]);
    expect(listingRow(tmp.db, id)).toMatchObject({ variant: options, urlCanonical: url });
  });

  it('is read without them by a search that comes to it as well', () => {
    stored(url, options);
    const hints = readHints(tmp.db, url);
    expect(hints.listingCurrency).toBe('unknown');
    expect(hints.variant).toBeNull();
  });
});

describe('an option that can pick a variant is always sent', () => {
  const sent = (urlCanonical: string, variant: Record<string, string>) =>
    selectorOf({ urlCanonical, variant, variantPin: null });

  it('beside tracking ones, and one that picks a condition, a seller or an offer', () => {
    const picks = { color: 'Red', conditionGroupCode: '2', selectedOfferId: 'A' };
    const url = `${PAGE}?athena=true&color=Red&conditionGroupCode=2&selectedOfferId=A`;
    expect(sent(url, { athena: 'true', ...picks })).toEqual({ options: picks });
  });

  it("when a shop's own option has the name of a tracking parameter: the link does not carry it", () => {
    // A shop's catalog names its options itself (sources directory/ucp.ts), "Tag" or "Ref" too.
    for (const name of ['Tag', 'Ref', 'athbdg']) {
      const option = { [name]: 'Red' };
      expect(sent(`${PAGE}?variant=42`, option)).toEqual({ options: option });
    }
    expect(sent(`${PAGE}?athbdg=L1400`, { athbdg: 'Red' })).toEqual({ options: { athbdg: 'Red' } });
  });

  it('when a word is tracking with one value only', () => {
    expect(sent(`${PAGE}?athena=Red`, { athena: 'Red' })).toEqual({ options: { athena: 'Red' } });
  });

  it("as the pin, whatever the row's options", () => {
    const pin = { by: 'default', key: 'sku:A1', selector: { sku: 'A1' }, label: 'A1' } as const;
    const variant = { athena: 'true' };
    const listing = { urlCanonical: `${PAGE}?athena=true`, variant, variantPin: pin };
    expect(selectorOf(listing)).toEqual({ sku: 'A1' });
  });
});
