// `list_watches`: the profile's watches that are not deleted, newest first as the UI lists them,
// each with the first listing it tracks. No price is compared to choose that listing.
import type { WatchListingView, WatchView } from '@agentic-dasher/shared';
import { z } from 'zod';
import {
  asOf,
  chatTool,
  fitted,
  quotedText,
  shownPrice,
  shownWatch,
  type ToolDeps,
} from './common.ts';

export const WATCHES_SHOWN = 25;

export function listWatches(deps: ToolDeps) {
  const { services, scope } = deps;

  const firstOf = (w: WatchView) =>
    services.watches.get(scope.profileId, w.id).listings.find((l) => l.role === 'tracked');

  function withListing(w: WatchView, first: WatchListingView | undefined) {
    return {
      ...shownWatch(w),
      first_tracked_listing:
        first === undefined
          ? null
          : {
              listing_id: first.listingId,
              store: quotedText('store', first.storeHost),
              title: quotedText('title', first.title === '' ? null : first.title),
              price: shownPrice(first.price?.effective ?? null),
              price_read_at: first.price?.observedAt ?? null,
              price_freshness: first.freshness,
              // As `get_listing` says it: a watch's view knows no search's read.
              condition:
                services.stored.lastStated([first.listingId]).get(first.listingId)?.condition ??
                first.condition,
              availability: first.availability,
              trust: first.trustTier,
              page_gone: first.gone !== null,
            },
    };
  }

  return chatTool(deps, {
    name: 'list_watches',
    description:
      'Lists the person’s price watches, newest first: status, target price, alert rules, and the first listing each one tracks with its last price. Prices are integers in minor units of the currency beside them.',
    schema: z.strictObject({}),
    execute(_args, _context, show) {
      const all = services.watches.list(scope.profileId);
      const newest = all.slice(0, WATCHES_SHOWN);
      const firsts = newest.map(firstOf);
      return fitted([newest.map((w, i) => withListing(w, firsts[i]))], ([watches = []]) => {
        show({ watched: firsts.slice(0, watches.length).flatMap((l) => l ?? []) });
        return { as_of: asOf(scope), watches, left_out: all.length - watches.length };
      });
    },
  });
}
