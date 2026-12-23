// `get_listing`: what is stored of one listing of this profile. It reads no page: the prices are
// those of the newest search that found it and of the watches that follow it, each with its time.
//
// Its result says so, gives no time of the call, and names stock and a gone page as of when they were
// read: with the hour of the call beside them a model said "the shop's page was read just now" (live,
// P2-8d-f1).
import { Id } from '@agentic-dasher/shared';
import { z } from 'zod';
import { chatTool, noSuchListing, quotedText, shownPrice, type ToolDeps } from './common.ts';
import { shownRow } from './search-products.ts';

/** Watches shown for one listing. */
export const WATCHES_SHOWN = 5;

const NO_PAGE_WAS_READ =
  'This call read no page: what it says of the page is as of the last read of it. Of the tools only search_products reads a page.';

const schema = z.strictObject({
  listing_id: Id.describe('A listing id from a search or watch result.'),
});

export function getListing(deps: ToolDeps) {
  const { services, scope } = deps;
  const rowOf = (...[row, listing]: Parameters<typeof shownRow>) => {
    const { availability, ...rest } = shownRow(row, listing);
    return { ...rest, availability_when_read: availability };
  };
  return chatTool(deps, {
    name: 'get_listing',
    description:
      'Shows what is stored about one listing found by a search or followed by a watch: store, title, condition, trust, and the last prices read with their times. It reads no page: of the tools only search_products does.',
    schema,
    execute({ listing_id: id }, _context, show) {
      const own = services.stored.listing(scope.profileId, id);
      if (own === null) throw noSuchListing();
      const { listing, found, watchIds } = own;
      const followed = watchIds.slice(0, WATCHES_SHOWN).flatMap((watchId) => {
        const { listings } = services.watches.get(scope.profileId, watchId);
        const l = listings.find((x) => x.listingId === id);
        return l === undefined ? [] : [{ watchId, l }];
      });
      const watches = followed.map(({ watchId, l }) => ({
        watch_id: watchId,
        role: l.role,
        price: shownPrice(l.price?.effective ?? null),
        price_read_at: l.price?.observedAt ?? null,
        price_freshness: l.freshness,
        availability_when_read: l.availability,
      }));
      show({
        rows: found === null ? [] : [found],
        watched: followed.map(({ l }) => ({ listingId: id, price: l.price })),
      });
      return {
        no_page_was_read: NO_PAGE_WAS_READ,
        listing_id: id,
        store: quotedText('store', listing.host),
        title: quotedText('title', listing.title),
        condition: listing.condition,
        trust: listing.trustTier,
        currency: listing.currency,
        page_gone_when_last_read: listing.gone,
        last_search:
          found === null
            ? null
            : {
                search_id: found.searchId,
                group: found.row.group ?? 'set_apart',
                ...rowOf(found.row, listing),
              },
        watches,
        watches_left_out: watchIds.length - watches.length,
      };
    },
  });
}
