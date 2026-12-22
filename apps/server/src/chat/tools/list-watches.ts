// `list_watches`: the profile's watches that are not deleted, newest first as the UI lists them,
// each with the first listing it tracks. No price is compared to choose that listing.
import type { WatchView } from '@agentic-dasher/shared';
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

  function withListing(w: WatchView) {
    const first = services.watches
      .get(scope.profileId, w.id)
      .listings.find((l) => l.role === 'tracked');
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
              condition: first.condition,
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
    execute() {
      const all = services.watches.list(scope.profileId);
      return fitted([all.slice(0, WATCHES_SHOWN).map(withListing)], ([watches = []]) => ({
        as_of: asOf(scope),
        watches,
        left_out: all.length - watches.length,
      }));
    },
  });
}
