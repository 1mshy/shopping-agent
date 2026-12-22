// `search_products`: starts a search through the search service, which saves it before any request
// (S§2.9), waits for its end, and shows the stored result as the search core ranked it. When the
// time tools have runs out, or the run is cancelled, the search is cancelled: that is what makes it
// store the partial result and coverage this then returns, marked partial (S§2.8).
import { type ResultRow, searchInputPath } from '@agentic-dasher/core';
import type { CoverageRecord } from '@agentic-dasher/shared';
import { z } from 'zod';
import { nodeTimers, type Timers } from '../../scheduler/time.ts';
import type { SearchRunView, StartRefusal, StoredResult } from '../../search/types.ts';
import { barcodeStated } from '../amount.ts';
import { listingsById, rowsOf, type StoredListing } from '../stored.ts';
import {
  asOf,
  chatTool,
  fitted,
  marketNotSet,
  quotedText,
  shownPrice,
  type ToolDeps,
  ToolRefused,
} from './common.ts';

export const ROWS_PER_GROUP = 8;
/**
 * The search is cut this long before the tool's own deadline, so its partial result is stored and
 * returned: the loop drops what a tool returns after it.
 */
export const CUT_MARGIN_MS = 3_000;
/** Of that margin, how long the cut search may take to store its end. */
export const END_WAIT_MS = 2_000;

const schema = z.strictObject({
  query: z
    .string()
    .min(1)
    .max(200)
    .describe('One product: its name with brand and model, or a barcode the person wrote.'),
});

const REFUSED: Record<Exclude<StartRefusal, 'market_not_set'>, string> = {
  invalid_input: 'Search for one product by its name.',
  market_changed: 'Search again.',
  busy: 'Tell the person other searches are still running, and to try again shortly.',
  storage_failed: 'Tell the person the search could not be saved.',
};

/** Resolves true when the search ended, false when `ms` passed or `signal` fired first. */
function ended(done: Promise<void>, timers: Timers, ms: number, signal?: AbortSignal) {
  return new Promise<boolean>((resolve) => {
    const finish = (value: boolean) => {
      timers.clearTimeout(handle);
      signal?.removeEventListener('abort', cut);
      resolve(value);
    };
    const cut = () => finish(false);
    const handle = timers.setTimeout(cut, ms);
    signal?.addEventListener('abort', cut, { once: true });
    void done.then(() => finish(true));
    if (signal?.aborted) cut();
  });
}

/** The record's counts per kind of source; listings are counted at the stores, each once. */
function shownCoverage(record: CoverageRecord | null) {
  if (record === null) return null;
  const count = (sources: CoverageRecord['sources']) => ({
    enabled: sources.filter((s) => s.enabled).length,
    attempted: sources.filter((s) => s.attempted).length,
    completed: sources.filter((s) => s.completed).length,
    walled: sources.filter((s) => s.walled).length,
    timed_out: sources.filter((s) => s.timedOut).length,
  });
  const of = (kind: CoverageRecord['sources'][number]['kind']) =>
    record.sources.filter((s) => s.kind === kind);
  const stores = of('store');
  return {
    stores: count(stores),
    web_search_engines: count(of('web_search')),
    catalog: count(of('catalog')),
    marketplaces: count(of('marketplace')),
    listings_verified: stores.reduce((n, s) => n + s.verified, 0),
    listings_without_verified_price: stores.reduce((n, s) => n + s.foundUnverified, 0),
  };
}

/** A result row as stored: its place and labels are the search core's. */
export function shownRow(row: ResultRow, listing: StoredListing | undefined) {
  return {
    listing_id: row.listingId,
    store: row.host,
    title: quotedText('title', listing?.title ?? null),
    price: shownPrice(row.price),
    condition: row.condition,
    availability: row.availability ?? 'unknown',
    trust: row.trustTier,
    match: row.relation,
    match_decided_by: row.decidedBy,
    section: row.section,
    set_apart_because: row.apart,
    price_read_at: row.price === null ? null : row.observedAt,
  };
}

function shownRanked(
  stored: Extract<StoredResult, { kind: 'ranked' }>,
  listings: ReadonlyMap<number, StoredListing>,
  head: object,
): object {
  const { headline, noHeadline, groups, apart } = stored.result;
  const all = [groups.exact, groups.substitute, groups.used, apart];
  const top = headline && listings.get(headline.listingId);
  const shown = all.map((rows) =>
    rows.slice(0, ROWS_PER_GROUP).map((r) => shownRow(r, listings.get(r.listingId))),
  );
  return fitted(shown, (kept) => {
    const group = (i: number) => ({
      rows: kept[i] ?? [],
      left_out: (all[i]?.length ?? 0) - (kept[i]?.length ?? 0),
    });
    return {
      ...head,
      identity_checked_by_rules_only: stored.rulesOnly,
      headline:
        headline === null
          ? { listing_id: null, none_because: noHeadline }
          : {
              listing_id: headline.listingId,
              store: top?.host ?? null,
              title: quotedText('title', top?.title ?? null),
              price: shownPrice(headline.price),
              condition: headline.condition ?? 'unknown',
              availability: headline.availability,
              qualified_stores: headline.qualifiedStores,
              meaning: 'lowest verified price among the offers checked',
            },
      exact: group(0),
      substitute: group(1),
      used: group(2),
      set_apart: group(3),
    };
  });
}

export function searchProducts(deps: ToolDeps) {
  const { services, scope } = deps;
  const { db, search } = services;
  const timers = services.timers ?? nodeTimers;

  function shown(view: SearchRunView): object {
    const head = {
      search_id: view.id,
      status: view.status,
      partial: view.status !== 'completed',
      as_of: asOf(scope),
      coverage: shownCoverage(view.coverage),
    };
    const stored = view.result;
    if (stored?.kind === 'failed') {
      throw new ToolRefused(
        'search_failed',
        'a search that stopped on an internal error',
        'Tell the person the search failed and that they can try again.',
      );
    }
    // Cut before it started, or its end not stored in time: the record is all there is.
    if (stored?.kind !== 'ranked') return { ...head, partial: true, no_result: true };
    const ids = rowsOf(stored.result).map((r) => r.listingId);
    return shownRanked(stored, listingsById(db, ids), head);
  }

  return chatTool(deps, {
    name: 'search_products',
    description:
      'Searches shops in the person’s market for one product and returns verified offers, grouped and ordered by code, with what was checked. Prices are integers in minor units of the currency beside them. A partial result was cut short: say so. Does not take a link.',
    schema,
    async execute({ query }, context) {
      if (scope.market === null) throw marketNotSet();
      const input = searchInputPath(query);
      const link = input.ok
        ? input.path === 'deterministic' && input.input.kind === 'url'
        : input.refusal === 'not_an_http_link';
      if (link) {
        throw new ToolRefused(
          'link_not_accepted',
          'a link in place of a product name',
          'Search by the product name, or ask the person to paste the link in the search box.',
        );
      }
      // A barcode confirms identity by itself, so it is the person's or none (S§5.4).
      if (
        input.ok &&
        input.path === 'deterministic' &&
        input.input.kind === 'gtin' &&
        !barcodeStated(input.input.name, scope.userMessages)
      ) {
        throw new ToolRefused(
          'barcode_not_stated',
          'a barcode the person did not write',
          'Search by the product name, or ask the person for the barcode.',
        );
      }
      const waitMs = context.timeLeftMs - CUT_MARGIN_MS;
      if (waitMs <= 0) {
        throw new ToolRefused(
          'no_time_left',
          'a search asked for when this run has almost no time left',
          'Answer from what you have, and say the search was not run.',
        );
      }
      const started = search.start({ input: query, profileId: scope.profileId });
      if (!started.ok) {
        if (started.code === 'market_not_set') throw marketNotSet();
        throw new ToolRefused(started.code, started.message, REFUSED[started.code]);
      }
      const id = started.searchRunId;
      if (!(await ended(search.settled(id), timers, waitMs, context.signal))) {
        search.cancel(id);
        await ended(search.settled(id), timers, END_WAIT_MS);
      }
      const view = search.get(id);
      if (view === null) throw new Error('a started search has no row');
      return shown(view);
    },
  });
}
