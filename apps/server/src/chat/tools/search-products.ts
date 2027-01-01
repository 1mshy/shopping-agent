// `search_products`: starts a search through the search service, which saves it before any request
// (S§2.9), waits for its end, and shows the stored result as the search core ranked it. When the
// time tools have runs out, or the run is cancelled, the search is cancelled: that is what makes it
// store the partial result and coverage this then returns, marked partial (S§2.8).
import { type ResultRow, searchInputPath } from '@agentic-dasher/core';
import type { CoverageRecord } from '@agentic-dasher/shared';
import { z } from 'zod';
import { nodeTimers, type Timers } from '../../scheduler/time.ts';
import { isPlainQuery } from '../../search/plain-query.ts';
import {
  SEARCH_DEADLINE_MS,
  type SearchRunView,
  type StartRefusal,
  type StoredResult,
} from '../../search/types.ts';
import { barcodeStated } from '../amount.ts';
import { headlinePin, type Shown } from '../pins.ts';
import { searchHandles } from '../slots.ts';
import { rowsOf, type StoredListing } from '../stored.ts';
import { rulesAlone } from '../unusual.ts';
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
/** Searches one run may start, one after another; each has a model budget of its own. */
export const MAX_SEARCHES = 3;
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

/**
 * False only when the search ended `completed`, nothing in its coverage record timed out, was cut or
 * is missing from it (what became of that is not known), and it ended within its deadline of being saved. The last stands for a step the deadline cut
 * (the interpret call, the judge), which the record names in `modelSteps` since P2-F7 and this does
 * not read yet. The row has no start-of-work time, so a search that waited in the queue can be
 * called partial when it is whole: the safe side.
 */
function isPartial(view: SearchRunView, deadlineMs: number): boolean {
  const { status, coverage, createdAt, endedAt } = view;
  if (status !== 'completed' || coverage === null || createdAt === null || endedAt === null) {
    return true;
  }
  if (coverage.sourcesLeftOut !== undefined) return true;
  if (coverage.sources.some((s) => s.timedOut)) return true;
  return Date.parse(endedAt) - Date.parse(createdAt) >= deadlineMs;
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
    // Only of a cancelled search (P2-W3b): these were asked, and neither answered nor timed out.
    ...(sources.some((s) => s.stopped)
      ? { stopped_before_done: sources.filter((s) => s.stopped).length }
      : {}),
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
    // The counts above can be too low then (P2-V3-f2).
    ...(record.sourcesLeftOut === undefined
      ? {}
      : { sources_left_out_by_an_error: record.sourcesLeftOut }),
  };
}

/** A result row as stored: its place and labels are the search core's. */
export function shownRow(row: ResultRow, listing: StoredListing | undefined) {
  return {
    listing_id: row.listingId,
    store: quotedText('store', row.host),
    title: quotedText('title', listing?.title ?? null),
    price: shownPrice(row.price),
    condition: row.condition,
    // The class of condition word in a title or an option of it, beside what its page states.
    title_condition: row.titleCondition ?? null,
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
  head: { readonly search_id: number },
  show: (rows: Partial<Shown>) => void,
): object {
  const { headline, noHeadline, groups, apart } = stored.result;
  const all = [groups.exact, groups.substitute, groups.used, apart];
  const top = headline && listings.get(headline.listingId);
  const topRow = rowsOf(stored.result).find((r) => r.listingId === headline?.listingId);
  const shown = all.map((rows) =>
    rows.slice(0, ROWS_PER_GROUP).map((r) => shownRow(r, listings.get(r.listingId))),
  );
  const searchId = head.search_id;
  return fitted(shown, (kept) => {
    // The headline is shown whole, also where its row was left out.
    const rows = all.flatMap((group, i) => group.slice(0, kept[i]?.length ?? 0));
    show({
      rows: [...(topRow ? [topRow] : []), ...rows].map((row) => ({ searchId, row })),
      headlines: [headlinePin(searchId, stored)],
    });
    const group = (i: number) => ({
      rows: kept[i] ?? [],
      left_out: (all[i]?.length ?? 0) - (kept[i]?.length ?? 0),
    });
    return {
      ...head,
      ...rulesAlone(topRow ? { match_decided_by: topRow.decidedBy } : null, kept.flat()),
      headline:
        headline === null
          ? { listing_id: null, none_because: noHeadline }
          : {
              listing_id: headline.listingId,
              store: quotedText('store', top?.host ?? null),
              title: quotedText('title', top?.title ?? null),
              price: shownPrice(headline.price),
              condition: headline.condition ?? 'unknown',
              title_condition: topRow?.titleCondition ?? null,
              match_decided_by: topRow?.decidedBy ?? null,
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
  const { stored: reads, search } = services;
  const timers = services.timers ?? nodeTimers;

  function shown(view: SearchRunView, show: (rows: Partial<Shown>) => void): object {
    const head = {
      search_id: view.id,
      status: view.status,
      partial: isPartial(view, reads.searchDeadlineMs(view.id) ?? SEARCH_DEADLINE_MS),
      as_of: asOf(scope),
      coverage: shownCoverage(view.coverage),
      ...searchHandles(view, scope.userMessages),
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
    if (stored?.kind !== 'ranked') {
      show({ headlines: [headlinePin(view.id, stored)] });
      return { ...head, partial: true, no_result: true };
    }
    const ids = rowsOf(stored.result).map((r) => r.listingId);
    return shownRanked(stored, reads.listings(ids), head, show);
  }

  return chatTool(deps, {
    name: 'search_products',
    description:
      'Searches shops in the person’s market for one product and returns verified offers, grouped and ordered by code, with what was checked. Prices are integers in minor units of the currency beside them. Say if a result is partial (cut short, or a source timed out or left out) or match_decided_by "rules" (no model confirmed it). Takes plain words, no link; only a few searches per answer.',
    schema,
    sequential: true,
    async execute({ query }, context, show) {
      if (scope.market === null) throw marketNotSet();
      const input = searchInputPath(query);
      // What the search itself would take for a link ("node.js" alone) is one, whoever wrote it.
      const link = input.ok && input.path === 'deterministic' && input.input.kind === 'url';
      if (link || !isPlainQuery(query, scope.userMessages)) {
        throw new ToolRefused(
          'query_not_plain',
          'a query with a link, a search operator, or a site name the person did not write',
          'Search by the product name alone. The person can paste a link in the search box.',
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
      if (scope.counts.searches >= MAX_SEARCHES) {
        throw new ToolRefused(
          'search_limit',
          'a further search in a run that has started all the searches it may',
          'Answer from the results you have, and say what you did not search for.',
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
      const started = search.start({ input: query, profileId: scope.profileId, origin: 'chat' });
      if (!started.ok) {
        if (started.code === 'market_not_set') throw marketNotSet();
        throw new ToolRefused(started.code, started.message, REFUSED[started.code]);
      }
      scope.counts.searches += 1;
      const id = started.searchRunId;
      if (!(await ended(search.settled(id), timers, waitMs, context.signal))) {
        search.cancel(id);
        await ended(search.settled(id), timers, END_WAIT_MS);
      }
      const view = search.get(id);
      if (view === null) throw new Error('a started search has no row');
      return shown(view, show);
    },
  });
}
