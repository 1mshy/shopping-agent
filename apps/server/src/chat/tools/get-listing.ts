// `get_listing`: what is stored of one listing of this profile. It reads no page: the prices are
// those of the newest search that found it and of the watches that follow it, each with its time.
import { Id } from '@agentic-dasher/shared';
import { z } from 'zod';
import { ownListing } from '../stored.ts';
import { asOf, chatTool, noSuchListing, quotedText, shownPrice, type ToolDeps } from './common.ts';
import { shownRow } from './search-products.ts';

/** Watches shown for one listing. */
const WATCHES_SHOWN = 5;

const schema = z.strictObject({
  listing_id: Id.describe('A listing id from a search or watch result.'),
});

export function getListing(deps: ToolDeps) {
  const { services, scope } = deps;
  return chatTool(deps, {
    name: 'get_listing',
    description:
      'Shows what is stored about one listing found by a search or followed by a watch: store, title, condition, trust, and the last prices read with their times. It does not read the page again.',
    schema,
    execute({ listing_id: id }) {
      const own = ownListing(services.db, scope.profileId, id);
      if (own === null) throw noSuchListing();
      const { listing, found, watchIds } = own;
      const watches = watchIds.slice(0, WATCHES_SHOWN).flatMap((watchId) => {
        const l = services.watches
          .get(scope.profileId, watchId)
          .listings.find((x) => x.listingId === id);
        if (l === undefined) return [];
        return [
          {
            watch_id: watchId,
            role: l.role,
            price: shownPrice(l.price?.effective ?? null),
            price_read_at: l.price?.observedAt ?? null,
            price_freshness: l.freshness,
            availability: l.availability,
          },
        ];
      });
      return {
        listing_id: id,
        as_of: asOf(scope),
        store: listing.host,
        title: quotedText('title', listing.title),
        condition: listing.condition,
        trust: listing.trustTier,
        currency: listing.currency,
        page_gone: listing.gone,
        last_search:
          found === null
            ? null
            : {
                search_id: found.searchId,
                group: found.row.group ?? 'set_apart',
                ...shownRow(found.row, listing),
              },
        watches,
        watches_left_out: watchIds.length - watches.length,
      };
    },
  });
}
