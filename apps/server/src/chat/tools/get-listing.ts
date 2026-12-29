// `get_listing`: what is stored of one listing of this profile. It reads no page: the prices are
// those of the newest search that found it and of the watches that follow it, each with its time.
//
// Its result says so, and how to answer whether something is still so: a model that was asked that began
// with "yes" and said only later when the page was read (live, P2-8d-f16). It gives no time of the call:
// with the hour of the call beside what was read a model said "the shop's page was read just now" (live,
// P2-8d-f1). A price and stock have each the time of its own read, since a watch's can come of two. A
// page is gone only once the sweep has confirmed it, by three reads over a day (sweep/gone.ts): `false`
// says that and no more, also when the last read found it gone.
//
// The condition is the one a read stated last, whoever's read that was; the time of that read is given
// only where it is this profile's, made by a search of its own or for a listing its watch follows, since
// it would else say when another person looked. What the searches made of it is said of each with what
// it looked for (verdicts.ts) and who started it (starters.ts), and never of the newest alone:
// `last_search` holds what that search read and not what it made of it.
import { Id } from '@agentic-dasher/shared';
import { z } from 'zod';
import { startedBy } from '../starters.ts';
import { A_MATCH_IS, newestOfEach, shownVerdict } from '../verdicts.ts';
import { chatTool, noSuchListing, quotedText, shownPrice, type ToolDeps } from './common.ts';
import { shownRow } from './search-products.ts';

/** Watches shown for one listing. */
export const WATCHES_SHOWN = 5;

const NO_PAGE_WAS_READ =
  'This call read no page, so it cannot show whether anything is still so: asked that, begin with when it was read, as in "When that was last read, it was …". A price, stock or condition here is as of the time beside it, the rest as it was stored before. Of the tools only search_products reads a page.';

const schema = z.strictObject({
  listing_id: Id.describe('A listing id from a search or watch result.'),
});

export function getListing(deps: ToolDeps) {
  const { services, scope } = deps;
  /** What a search read of the listing, by the names of `shownRow`. */
  const readBy = (row: Parameters<typeof shownRow>[0]) => {
    const { price, title_condition, availability, trust, price_read_at } = shownRow(row, undefined);
    return {
      ...{ price, title_condition, trust, price_read_at },
      ...{ availability_when_read: availability, availability_read_at: row.observedAt },
    };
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
        // The view calls it `current`, which it is only as far as the watches have read.
        price_is_from_last_watch_read: l.price === null ? null : l.freshness === 'current',
        availability_when_read: l.availability,
        availability_read_at: l.availabilityAt,
      }));
      show({
        rows: found === null ? [] : [found],
        watched: followed.map(({ l }) => ({ listingId: id, price: l.price })),
      });
      const judged = services.stored.judged(scope.profileId, [id]).get(id) ?? [];
      const { kept, leftOut } = newestOfEach(judged);
      const starters = services.stored.starters(
        scope.profileId,
        kept.map((v) => v.searchId),
      );
      const { condition, read } = services.stored.lastStated([id]).get(id) ?? {
        condition: listing.condition,
        read: null,
      };
      const isOwn = read?.bySearch
        ? judged.some((v) => v.observationId === read.id)
        : watchIds.length > 0;
      return {
        no_page_was_read: NO_PAGE_WAS_READ,
        listing_id: id,
        store: quotedText('store', listing.host),
        title: quotedText('title', listing.title),
        condition_when_read: condition,
        condition_read_at: isOwn ? (read?.at ?? null) : null,
        trust: listing.trustTier,
        currency: listing.currency,
        page_confirmed_gone: listing.gone,
        last_search: found === null ? null : { search_id: found.searchId, ...readBy(found.row) },
        searches: kept.map((v) => startedBy(shownVerdict(v), v.searchId, starters)),
        ...(leftOut > 0 ? { searches_left_out: leftOut } : {}),
        ...(kept.length > 0 ? { a_match_is: A_MATCH_IS } : {}),
        watches,
        watches_left_out: watchIds.length - watches.length,
      };
    },
  });
}
