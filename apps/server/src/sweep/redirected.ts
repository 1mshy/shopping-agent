// A stored read whose final address is not the listing's own (S§5.8): one `redirected_read` line in
// the sweep's log, so a person can judge later whether the price was the followed product's. It
// only reports: nothing reads it, and nothing in it can fail or change the check.
//
// "Not the listing's own" is the gone signal's comparison (gone.ts), asked about a read that
// answered: a trailing slash, letter case, http or https, `www.`, a tracking parameter, a market
// prefix or a collection path of the same product is the listing's own page and has no line.
//
// `askedUrl` and `finalUrl` are the two addresses compared: `askedUrl` is the page's or the shop's
// endpoint's, `url` the listing's page. All keep origin and path only: a query can hold a session or
// a person's parameter, and so can a path parameter (`;jsessionid=`). When only the query differs,
// `ended` says so.
//
// The stored title and ids are those from before this read, but the sweep fills or replaces them
// from whatever it reads: after a listing's first redirected read they can be the other page's.
//
// Once per listing, final address and `ended` while the process runs, and LINES_PER_LISTING at most
// for one listing, in memory: a restart logs each again.
import type { Database } from '@agentic-dasher/db';
import type { FetcherResult } from '@agentic-dasher/fetch';
import type { ListingRead, ReaderContext } from '@agentic-dasher/sources';
import { marketPrefixOf } from '../directory/storefront.ts';
import { goneSignal, productEndpointOf, queryOf, sameSite, segmentsOf } from './gone.ts';
import { readTitleOf } from './identity.ts';
import type { SweepLogger } from './log.ts';
import type { ListingRow, StoreRow } from './rows.ts';

type ReaderGetRequest = Parameters<ReaderContext['get']>[0];

const LINES_PER_LISTING = 5;
const MAX_ADDRESS = 300;
const MAX_TITLE = 200;
const MAX_ID = 100;

/** One request of a read that was answered `ok`, and where its answer came from. */
export interface ServedAnswer {
  readonly url: string;
  readonly rung: ReaderGetRequest['rung'];
  /** A currency steering request. */
  readonly optional: boolean;
  readonly finalUrl: string;
}

/** Notes one request of a read; anything but an answer is nothing. */
export function noteServed(
  served: ServedAnswer[],
  request: ReaderGetRequest,
  result: FetcherResult,
): void {
  if (result.outcome.kind !== 'ok' || result.response === null) return;
  const { url, rung, optional } = request;
  served.push({ url, rung, optional: optional === true, finalUrl: result.response.finalUrl });
}

type Ended = 'product_page' | 'home' | 'listing_page' | 'other_query' | 'other_site' | 'other_page';

/** The path without a market prefix, for pages the gone signal does not know as products. */
function pathOf(url: URL): string {
  return segmentsOf(url.pathname.slice(marketPrefixOf(url.pathname).length)).join('/');
}

/** Where an answer ended when that is another address than the one asked; null when it is not. */
function endedElsewhere(asked: string, finalUrl: string, marketPrefix: string): Ended | null {
  const from = URL.parse(asked);
  const to = URL.parse(finalUrl);
  if (from === null || to === null) return null;
  if (!sameSite(from.hostname, to.hostname)) return 'other_site';
  const signal = goneSignal(
    { reason: 'no_price', fetch: null },
    {
      url: asked,
      marketPrefix,
      page: { outcome: { kind: 'ok', rung: 'http' }, finalUrl },
      productEndpoint: null,
      endpointProven: false,
    },
  );
  if (signal.kind === 'answered' || pathOf(from) === pathOf(to)) {
    return queryOf(from) === queryOf(to) ? null : 'other_query';
  }
  if (signal.kind === 'moved') return 'product_page';
  if (signal.kind === 'weak') return signal.reason === 'redirected_home' ? 'home' : 'listing_page';
  return 'other_page';
}

/** One line of text: trimmed, cut, with no control or format character, or null when empty. */
function plain(text: string | null, max: number): string | null {
  // Cut first: the cut can leave half of a surrogate pair, which the pattern then takes out.
  const cut = (text ?? '').trim().slice(0, max);
  return cut.replace(/[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]+/gu, ' ').trim() || null;
}

/** The ids a listing or a read states, each null where it states none. */
function idsOf(ids: {
  readonly externalId: string | null;
  readonly sku: string | null;
  readonly gtin?: string | null;
  readonly mpn?: string | null;
}) {
  return {
    externalId: plain(ids.externalId, MAX_ID),
    sku: plain(ids.sku, MAX_ID),
    gtin: plain(ids.gtin ?? null, MAX_ID),
    mpn: plain(ids.mpn ?? null, MAX_ID),
  };
}

/**
 * An address as every line of the sweep's log shows it: origin and path, without the query, the
 * fragment and path parameters, one line of text; null when there is none or it does not parse.
 */
export function addressOf(raw: string | null): string | null {
  const url = raw === null ? null : URL.parse(raw);
  if (url === null) return null;
  return plain(`${url.origin}${url.pathname.replace(/;[^/]*/g, '')}`, MAX_ADDRESS);
}

/** What each listing has had a line for, per database handle (as check.ts `steeringMemories`). */
const logged = new WeakMap<Database, Map<number, Set<string>>>();

/** Logs a stored read that ended at another address than the listing's own. Never throws. */
export function logRedirectedRead(
  log: SweepLogger,
  db: Database,
  input: {
    readonly at: string;
    readonly observationId: number;
    /** The listing as it was before this read. */
    readonly listing: ListingRow;
    readonly store: StoreRow;
    readonly read: ListingRead;
    readonly served: readonly ServedAnswer[];
  },
): void {
  try {
    const { at, observationId, listing, store, read } = input;
    // The request the read came from. One endpoint reader applies to a listing and it asks for the
    // product first; a steered read is the answer to its steering request.
    const steered = read.steering?.outcome === 'steered';
    const answer = input.served.find((s) => s.rung === read.rung && s.optional === steered);
    if (answer === undefined) return;
    if (read.rung === 'api' && productEndpointOf(listing.urlCanonical, answer.finalUrl)) return;
    const ended = endedElsewhere(answer.url, answer.finalUrl, store.marketPrefix);
    if (ended === null) return;

    const finalUrl = addressOf(answer.finalUrl);
    const byListing = logged.get(db) ?? new Map<number, Set<string>>();
    logged.set(db, byListing);
    const had = byListing.get(listing.id) ?? new Set<string>();
    byListing.set(listing.id, had);
    const key = `${ended} ${finalUrl}`;
    if (had.has(key) || had.size >= LINES_PER_LISTING) return;
    log({
      level: 'info',
      event: 'redirected_read',
      at,
      listingId: listing.id,
      observationId,
      storeId: store.id,
      host: store.host,
      by: read.rung === 'api' ? 'endpoint' : 'page',
      ended,
      url: addressOf(listing.urlCanonical),
      askedUrl: addressOf(answer.url),
      finalUrl,
      storedTitle: plain(readTitleOf(listing), MAX_TITLE),
      readTitle: plain(read.title, MAX_TITLE),
      storedIds: idsOf({
        ...listing.identifiers,
        externalId: listing.externalId,
        sku: listing.sku,
      }),
      readIds: idsOf(read.identifiers),
    });
    // After the line, so one that could not be written is tried again.
    had.add(key);
  } catch {
    // A line that cannot be made or written never fails a check.
  }
}
