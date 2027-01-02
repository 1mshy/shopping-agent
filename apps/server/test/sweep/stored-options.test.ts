// The options a read sends for a listing (S§5.2 "Pinned at the first read"). Intake once stored a
// link's tracking parameters as options of the variant, which no page can answer: such a listing is
// read and judged without them, its row and its verdicts left as they are, and the checks that failed
// for them do not count towards giving up the person's currency. An option that can pick a variant is
// always sent.
import { readFileSync } from 'node:fs';
import { listingFingerprint, MATCHER_VERSION, specFingerprint } from '@agentic-dasher/core';
import { schema } from '@agentic-dasher/db';
import {
  CookieJars,
  type Fetcher,
  type FetcherRequest,
  type FetcherResult,
} from '@agentic-dasher/fetch';
import type { DecidedBy, MatchRelation } from '@agentic-dasher/shared';
import { type ReadRequest, readListing, shopifyReader } from '@agentic-dasher/sources';
import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { readHints, storefrontOf } from '../../src/search/store.ts';
import { notNewOf } from '../../src/sweep/condition.ts';
import {
  askedOf,
  CODE_ONLY_VERSIONS,
  identityOf,
  listingIdentityOf,
  PINNED_VARIANT,
} from '../../src/sweep/identity.ts';
import { checkListing } from '../../src/sweep/index.ts';
import { selectorOf } from '../../src/sweep/rows.ts';
import {
  CA,
  Clock,
  checkRow,
  depsOf,
  follow,
  insertListing,
  insertStore,
  insertWatch,
  listingRow,
  MIN,
  observationsOf,
  readOf,
  Script,
  storeRow,
  TempDb,
  watchRow,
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
function stored(
  url: string,
  variant: Record<string, string>,
  platform: 'shopify' | 'unknown' = 'unknown',
): number {
  const storeId = insertStore(tmp.db, { host: new URL(url).hostname, platform });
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

describe('the failures such options caused do not give up the currency (S§5.2 "Currency steering")', () => {
  const H = 60 * MIN;
  const LINK = 'https://sock.example.com/products/sock?_gsid=x&variant=11';

  /** A Shopify shop that bills 14.00 CAD under `?currency=CAD` and 10.00 USD otherwise. */
  function shop() {
    const shared = new CookieJars();
    const state = { busy: false };
    const shopFetcher = {
      get: async (
        request: Pick<FetcherRequest, 'url' | 'rung' | 'session'>,
      ): Promise<FetcherResult> => {
        const url = new URL(request.url);
        if (state.busy && url.searchParams.has('currency')) {
          const outcome = { kind: 'rate_limited', rung: request.rung, retryAfterMs: null } as const;
          return { outcome, response: null, robots: null, closedUntil: null };
        }
        const jar = (request.session ?? shared).jar(url.hostname);
        const held = /cart_currency=([A-Z]{3})/.exec(jar.header(request.url, clock.now()) ?? '');
        const currency = url.searchParams.get('currency') ?? held?.[1] ?? 'USD';
        const setCookies = [`cart_currency=${currency}; path=/`];
        jar.store(setCookies, request.url, clock.now());
        const price = currency === 'CAD' ? 1400 : 1000;
        const variants = [{ id: 11, title: 'S', option1: 'S', available: true, price }];
        const text = JSON.stringify({
          ...{ id: 1, title: 'Sock', handle: 'sock', options: [{ name: 'Size' }], variants },
        });
        const contentType = 'application/json; charset=utf-8';
        return {
          outcome: { kind: 'ok', rung: request.rung },
          response: {
            ...{ status: 200, finalUrl: request.url, headers: { 'content-type': contentType } },
            ...{ setCookies, contentType, body: new TextEncoder().encode(text), text },
          },
          robots: null,
          closedUntil: null,
        };
      },
    };
    return { fetcher: shopFetcher, state };
  }

  /** A row stored so 48 h ago, its last `failed` checks failed, at a shop of unknown currency. */
  function failing(failed: number, variant: Record<string, string> = { _gsid: 'x' }, url = LINK) {
    const id = stored(url, variant, 'shopify');
    tmp.db.orm.update(schema.store).set({ baseCurrency: 'unknown' }).run();
    tmp.db.orm
      .update(schema.listing)
      .set({ consecutiveErrors: failed })
      .where(eq(schema.listing.id, id))
      .run();
    clock.advance(48 * H);
    return id;
  }

  async function shopSweep(id: number, from: Fetcher) {
    clock.advance(30 * MIN);
    const deps = { ...depsOf(tmp, clock, new Script().read), fetcher: from };
    const { readListing: _scripted, ...real } = deps;
    const options = { force: true };
    const checked = await checkListing({ ...real, endpointReaders: [shopifyReader] }, id, options);
    return checked.outcome.kind;
  }
  const prices = (id: number) => observationsOf(tmp.db, id).map((o) => [o.currency, o.sticker]);

  it.each([0, 3, 9])('a sweep after %i failed checks asks for it and keeps it', async (failed) => {
    const id = failing(failed);
    const { fetcher: from } = shop();
    expect([await shopSweep(id, from), await shopSweep(id, from)]).toEqual(['read', 'read']);
    expect(prices(id)).toEqual([
      ['CAD', 1400],
      ['CAD', 1400],
    ]);
    expect(listingRow(tmp.db, id)).toMatchObject({ currency: 'CAD', variant: { _gsid: 'x' } });
  });

  it('nor when the shop refuses that request at first: unread until it answers', async () => {
    const id = failing(3);
    const { fetcher: from, state } = shop();
    state.busy = true;
    expect([await shopSweep(id, from), await shopSweep(id, from)]).toEqual(['failed', 'failed']);
    expect(listingRow(tmp.db, id)).toMatchObject({ currency: 'unknown', consecutiveErrors: 5 });
    state.busy = false;
    clock.advance(6 * H);
    expect(await shopSweep(id, from)).toBe('read');
    expect(prices(id)).toEqual([['CAD', 1400]]);
  });

  it('a search that comes to it asks for it as well', async () => {
    failing(9);
    const hints = readHints(tmp.db, LINK);
    expect(hints).toMatchObject({ listingCurrency: 'unknown', variant: null });
    const { storeId: _, ...sent } = hints;
    const { fetcher: from } = shop();
    const result = await readListing({ ...sent, url: LINK, market: CA }, [shopifyReader], {
      now: clock.now,
      get: async (request) => from.get(request),
    });
    expect(result.kind === 'read' && [result.read.currency, result.read.sticker]).toEqual([
      'CAD',
      1400,
    ]);
  });

  /** What a sweep and a search say of the listing's failed checks. */
  async function told(id: number, url: string) {
    const seen: ReadRequest[] = [];
    const scripted = new Script().push(url, { fail: 'server_error' });
    const deps = depsOf(tmp, clock, (request, readers, context) => {
      seen.push(request);
      return scripted.read(request, readers, context);
    });
    const hinted = readHints(tmp.db, url).failedChecks;
    await checkListing(deps, id, { force: true });
    return [seen[0]?.failedChecks, hinted];
  }

  it('for any other row they count: no option, a real one, one the link does not carry, a pin', async () => {
    const pin = { by: 'default', key: 'id:11', selector: { variantId: '11' }, label: 'S' } as const;
    const rows: [string, Record<string, string>, typeof pin | null][] = [
      ['https://a.example.com/products/sock?_gsid=x', {}, null],
      ['https://b.example.com/products/sock?_gsid=x&color=Red', { color: 'Red' }, null],
      ['https://c.example.com/products/sock', { Tag: 'Red' }, null],
      ['https://d.example.com/products/sock?_gsid=x', { _gsid: 'x' }, pin],
    ];
    for (const [url, variant, variantPin] of rows) {
      const id = failing(3, variant, url);
      tmp.db.orm.update(schema.listing).set({ variantPin }).where(eq(schema.listing.id, id)).run();
      expect(await told(id, url), url).toEqual([3, 3]);
    }
  });

  it('nor where the row holds an option of its product beside them', async () => {
    const url = 'https://e.example.com/products/sock?_gsid=x&color=Red';
    expect(await told(failing(3, { _gsid: 'x', color: 'Red' }, url), url)).toEqual([0, 0]);
  });

  it('only the steering is told so: the count shown and the wait after a failure stay', async () => {
    const other = 'https://a.example.com/products/sock?_gsid=x';
    const healed = failing(3);
    const plain = failing(3, {}, other);
    expect(await told(healed, LINK)).toEqual([0, 0]);
    expect(await told(plain, other)).toEqual([3, 3]);
    for (const id of [healed, plain]) {
      expect(listingRow(tmp.db, id)?.consecutiveErrors).toBe(4);
    }
    expect(checkRow(tmp.db, healed)?.nextCheckAt).toBe(checkRow(tmp.db, plain)?.nextCheckAt);
  });
});

describe('the matcher reads such a row as it is read: without those options', () => {
  // Values the matcher would take for a model number beside "V8".
  const older = { athieid: 'v0', athbdg: 'L1300' };
  const url = `${PAGE}?athbdg=L1300&athieid=v0`;
  const versions = { ...CODE_ONLY_VERSIONS, promptVersion: 'search-judge-1', modelId: 'm' };

  /** A name watch whose lookup found the listing, with a verdict of an earlier day when one is given. */
  function named(said?: { relation: MatchRelation; decidedBy: DecidedBy }) {
    const id = stored(url, older);
    const watchId = insertWatch(tmp.db, clock);
    const { watch } = schema;
    tmp.db.orm
      .update(watch)
      .set({ kind: 'query', input: 'Dyson V8' })
      .where(eq(watch.id, watchId))
      .run();
    follow(tmp.db, watchId, id, 'discovery');
    const rows = () => {
      const listing = listingRow(tmp.db, id);
      const store = listing && storeRow(tmp.db, listing.storeId);
      const w = watchRow(tmp.db, watchId);
      const { watchListing } = schema;
      const link = tmp.db.orm
        .select()
        .from(watchListing)
        .where(eq(watchListing.watchId, watchId))
        .get();
      if (!listing || !store || !w || !link) throw new Error('rows missing');
      return { listing, store, watch: w, link };
    };
    const at = rows();
    if (said !== undefined) {
      const model = said.decidedBy === 'model';
      // The key it was written under: all the options the row holds.
      const { urlCanonical, title } = at.listing;
      const key = {
        store: String(at.store.id),
        sku: null,
        url: urlCanonical,
        title,
        variant: older,
      };
      tmp.db.orm
        .insert(schema.matchVerdict)
        .values({
          ...{ specFp: specFingerprint(askedOf(at.watch)), differingAttrs: [], ...said },
          ...{ listingFp: listingFingerprint(key) },
          ...{ matcherVersion: MATCHER_VERSION, decidedAt: clock.iso() },
          ...{ promptVersion: model ? 'search-judge-1' : null, modelId: model ? 'm' : null },
        })
        .run();
    }
    return { id, identity: () => identityOf(tmp.db, { ...rows(), versions }) };
  }
  async function readAs(id: number, title: string | null) {
    clock.advance(30 * MIN);
    const read = readOf({ title });
    const result = { kind: 'read', read, methods: [], candidates: read.candidates } as const;
    const deps = depsOf(tmp, clock, async () => result);
    expect((await checkListing(deps, id, { force: true })).outcome.kind).toBe('read');
  }

  it('the product a name watch is for is confirmed by its page', async () => {
    const { id, identity } = named();
    await readAs(id, 'Dyson V8');
    expect(identity()).toMatchObject({ confirmed: true, relation: 'exact', by: 'rules' });
  });

  it('a verdict a person or the judge gave the row before holds after the read', async () => {
    const wrong = named({ relation: 'other_model', decidedBy: 'person' });
    expect(wrong.identity()).toMatchObject({ confirmed: false, markedWrong: true });
    await readAs(wrong.id, 'Dyson V8');
    expect(wrong.identity()).toMatchObject({ confirmed: false, markedWrong: true });

    tmp.dispose();
    tmp = new TempDb();
    // The page gives no title, so the rules say nothing and the judge's word is the one that counts.
    const judged = named({ relation: 'exact', decidedBy: 'model' });
    expect(judged.identity()).toMatchObject({ confirmed: true, by: 'model' });
    await readAs(judged.id, null);
    expect(judged.identity()).toMatchObject({ confirmed: true, by: 'model' });
  });

  it('the key of its verdicts holds them also once a variant is pinned', () => {
    const listing = listingRow(tmp.db, stored(url, older));
    const store = listing && storeRow(tmp.db, listing.storeId);
    if (!listing || !store) throw new Error('rows missing');
    const pin = { by: 'default', key: 'sku:A1', selector: { sku: 'A1' }, label: 'A1' } as const;
    expect(listingIdentityOf(listing, store).variant).toEqual(older);
    expect(listingIdentityOf({ ...listing, variantPin: pin }, store).variant).toEqual({
      ...older,
      [PINNED_VARIANT]: 'sku:A1',
    });
  });

  it('a word in them does not make the goods refurbished', () => {
    const carousel = { athznid: 'Refurbished' };
    const notNew = (link: string, variant: Record<string, string>) => {
      const listing = listingRow(tmp.db, stored(link, variant));
      if (listing === undefined) throw new Error('no listing');
      // Pinned to a variant whose options did not fit, it is judged by the pin's name beside them.
      const pin = { by: 'default', key: 'sku:A1', selector: { sku: 'A1' }, label: 'A1' } as const;
      const plain = notNewOf(tmp.db, listing, null);
      expect(notNewOf(tmp.db, { ...listing, variantPin: pin }, null)).toBe(plain);
      return plain;
    };
    expect(notNew(`${PAGE}?athznid=Refurbished`, carousel)).toBeNull();
    // The shop's own option is read, under any name.
    expect(notNew('https://a.example.com/p/1', carousel)).toBe('refurbished');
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

  it('unless the address carries its value among others of the same name', () => {
    // The intake kept the last of them, whichever place it has after the address was sorted.
    const url = `${PAGE}?athbdg=L1300&athbdg=L1400`;
    expect(sent(url, { athbdg: 'L1400' })).toBeNull();
    expect(sent(url, { athbdg: 'L1300' })).toBeNull();
    expect(sent(url, { athbdg: 'L1500' })).toEqual({ options: { athbdg: 'L1500' } });
  });

  it('when the address does not parse: nothing shows that the option came from it', () => {
    expect(sent('not an address', { athbdg: 'L1400' })).toEqual({ options: { athbdg: 'L1400' } });
  });

  it("as the pin, whatever the row's options", () => {
    const pin = { by: 'default', key: 'sku:A1', selector: { sku: 'A1' }, label: 'A1' } as const;
    const variant = { athena: 'true' };
    const listing = { urlCanonical: `${PAGE}?athena=true`, variant, variantPin: pin };
    expect(selectorOf(listing)).toEqual({ sku: 'A1' });
  });
});
