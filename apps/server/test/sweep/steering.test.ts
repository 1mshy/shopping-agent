// Currency steering through the sweep (S§5.2 "Currency steering", S§5.8 Intake): the real reader
// ladder behind checkListing, on a scripted fetcher. The pages are hand-written in the shape of
// canakit.com's (og tags, the store's own `SwitchCurrency.aspx?cid=` links); the CAD figure is
// invented. What the listing does with a steered read:
// - a listing with no currency yet adopts the steered read's (S§5.8: from the first real read);
// - a listing that already adopted another currency keeps it, and the steered read is stored in its
//   own currency as a mismatch, never compared and never rewriting history (S§2.2, PR 49).
import type { Fetcher, FetcherRequest, FetcherResult } from '@agentic-dasher/fetch';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { checkListing, type SweepDeps } from '../../src/sweep/index.ts';
import type { SweepLogRecord } from '../../src/sweep/log.ts';
import {
  CA,
  Clock,
  eventsOf,
  follow,
  insertListing,
  insertStore,
  insertWatch,
  listingRow,
  MIN,
  observationsOf,
  TempDb,
  watchRow,
} from './harness.ts';

const PAGE = 'https://www.canakit.com/raspberry-pi-5-8gb.html';
const SWITCH_CAD = 'https://www.canakit.com/Common/System/SwitchCurrency.aspx?cid=CAD';

const html = (amount: string, currency: string) => `<!DOCTYPE html><html lang="en"><head>
<title>Raspberry Pi 5 8GB</title>
<meta property="og:title" content="Raspberry Pi 5 8GB" />
<meta property="og:type" content="product" />
<meta property="og:price:amount" content="${amount}" />
<meta property="og:price:currency" content="${currency}" />
</head><body><ul>
<li><a href="/Common/System/SwitchCurrency.aspx?cid=USD">United States</a></li>
<li><a href="/Common/System/SwitchCurrency.aspx?cid=CAD">Canada</a></li>
</ul></body></html>`;

const USD = html('175.00', 'USD');
const CAD = html('239.95', 'CAD');

/** Answers each URL from its list in turn and records what was asked. */
function scripted(routes: Record<string, string[]>): Fetcher & { calls: FetcherRequest[] } {
  const calls: FetcherRequest[] = [];
  return {
    calls,
    async get(request): Promise<FetcherResult> {
      calls.push(request);
      const body = routes[request.url]?.shift();
      if (body === undefined) {
        return {
          outcome: { kind: 'not_found', rung: request.rung },
          response: null,
          robots: null,
          closedUntil: null,
        };
      }
      return {
        outcome: { kind: 'ok', rung: request.rung },
        response: {
          status: 200,
          finalUrl: request.url === SWITCH_CAD ? 'https://www.canakit.com/' : request.url,
          headers: { 'content-type': 'text/html; charset=utf-8' },
          setCookies: [],
          contentType: 'text/html; charset=utf-8',
          body: new TextEncoder().encode(body),
          text: body,
        },
        robots: null,
        closedUntil: null,
      };
    },
  };
}

let tmp: TempDb;
let clock: Clock;
let logs: SweepLogRecord[];

beforeEach(() => {
  tmp = new TempDb();
  clock = new Clock();
  logs = [];
});
afterEach(() => tmp.dispose());

function setup(currency: 'USD' | 'unknown') {
  const storeId = insertStore(tmp.db, { host: 'www.canakit.com', platform: 'unknown' });
  const listingId = insertListing(tmp.db, clock, { storeId, url: PAGE, currency });
  const watchId = insertWatch(tmp.db, clock);
  follow(tmp.db, watchId, listingId);
  return { listingId, watchId };
}

/** The real ladder (no platform readers: the page path) on the scripted fetcher. */
function deps(fetcher: Fetcher): SweepDeps {
  return {
    db: tmp.db,
    fetcher,
    now: clock.now,
    market: () => CA,
    endpointReaders: [],
    logger: (r) => logs.push(r),
  };
}

describe('the sweep with currency steering', () => {
  it('a new listing is read through the store’s switch and adopts the currency the store then states', async () => {
    const { listingId, watchId } = setup('unknown');
    const fetcher = scripted({ [PAGE]: [USD, CAD], [SWITCH_CAD]: [''] });
    const r = await checkListing(deps(fetcher), listingId, { force: true });
    expect(r.outcome.kind).toBe('read');
    // Three requests through the check's own bound fetcher: each under the read's deadline and
    // its request budget, as a product page (S§5.1).
    expect(fetcher.calls.map((c) => [c.url, c.rung, c.pageKind, c.budget !== undefined])).toEqual([
      [PAGE, 'http', 'product', true],
      [SWITCH_CAD, 'http', 'product', true],
      [PAGE, 'http', 'product', true],
    ]);
    expect(fetcher.calls[1]?.referer).toBe(PAGE);
    const obs = observationsOf(tmp.db, listingId);
    expect(obs.map((o) => [o.currency, o.sticker, o.readPath])).toEqual([
      ['CAD', 23_995, 'opengraph'],
    ]);
    // The stored candidates are the steered page's: the USD figure is not among them.
    expect(obs[0]?.rawCandidates.map((c) => c.value)).toEqual(['239.95']);
    expect(listingRow(tmp.db, listingId)?.currency).toBe('CAD');
    expect(watchRow(tmp.db, watchId)?.currency).toBe('CAD');
    expect(logs.filter((l) => l.event === 'currency_differs')).toHaveLength(0);
  });

  it('a listing that adopted USD keeps USD: the steered CAD read is a stored mismatch, never compared', async () => {
    const { listingId, watchId } = setup('unknown');
    // Before steering existed (or with the switch refused), the listing adopted USD.
    const before = scripted({ [PAGE]: [USD] });
    clock.advance(30 * MIN);
    await checkListing(deps(before), listingId, { force: true });
    expect(listingRow(tmp.db, listingId)?.currency).toBe('USD');

    for (let i = 0; i < 2; i++) {
      clock.advance(30 * MIN);
      const fetcher = scripted({ [PAGE]: [USD, CAD], [SWITCH_CAD]: [''] });
      const r = await checkListing(deps(fetcher), listingId, { force: true });
      expect(r.outcome.kind).toBe('read');
    }
    expect(observationsOf(tmp.db, listingId).map((o) => [o.currency, o.sticker])).toEqual([
      ['USD', 17_500],
      ['CAD', 23_995],
      ['CAD', 23_995],
    ]);
    // The listing's currency and its USD history stand; nothing is converted or relabelled.
    expect(listingRow(tmp.db, listingId)?.currency).toBe('USD');
    expect(watchRow(tmp.db, watchId)?.currency).toBe('USD');
    expect(logs.filter((l) => l.event === 'currency_differs')).toHaveLength(2);
    expect(eventsOf(tmp.db)).toHaveLength(0);
  });

  it('a switch robots disallows leaves the read in the store’s own currency, as before', async () => {
    const { listingId } = setup('unknown');
    const refusing: Fetcher & { calls: FetcherRequest[] } = scripted({ [PAGE]: [USD] });
    const inner = refusing.get;
    refusing.get = async (request) =>
      request.url === SWITCH_CAD
        ? {
            outcome: { kind: 'refused_by_policy', rung: 'http', reason: 'robots' },
            response: null,
            robots: null,
            closedUntil: null,
          }
        : inner(request);
    const r = await checkListing(deps(refusing), listingId, { force: true });
    expect(r.outcome.kind).toBe('read');
    expect(observationsOf(tmp.db, listingId).map((o) => [o.currency, o.sticker])).toEqual([
      ['USD', 17_500],
    ]);
    expect(listingRow(tmp.db, listingId)?.currency).toBe('USD');
  });
});
