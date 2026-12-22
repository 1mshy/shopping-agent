// `create_watch`: a watch on a stored listing of this profile, through the functions `POST /watches`
// calls (`create`, then `runLookup`). The address is read from the listing's row; the model passes an
// id. The one difference from the route: for a listing whose page is confirmed gone the lookup
// searches shops for the product, so it is left queued for the `watch-lookup` job, since no tool
// of the chat makes a request.
import { normaliseWatchInput } from '@agentic-dasher/core';
import { CreateWatchBody, Id } from '@agentic-dasher/shared';
import { z } from 'zod';
import { storefrontOf } from '../../search/store.ts';
import { type OwnListing, ownListing, type StoredListing } from '../stored.ts';
import {
  asOf,
  chatTool,
  marketNotSet,
  noSuchListing,
  shownWatch,
  statedTarget,
  type ToolDeps,
  ToolRefused,
} from './common.ts';

const schema = z.strictObject({
  listing_id: Id.describe('The listing to watch: an id from a search or get_listing.'),
  target_price_minor: z
    .int()
    .positive()
    .nullable()
    .describe(
      'The target the person wrote, in minor units of the listing’s currency (cents for dollars). Null when they gave none.',
    ),
});

/**
 * Whether a watch made from the listing's address follows this very listing. Not so for a variant
 * a person switched to (`#variant=…`, which intake drops) or a listing kept under a storefront its
 * address does not name: a watch would follow another listing, with another price.
 */
function namedByItsAddress(l: StoredListing): boolean {
  const n = normaliseWatchInput(l.url);
  if (!n.ok || n.kind !== 'product' || n.value !== l.url) return false;
  const front = storefrontOf(l.url);
  return front.host === l.host && front.marketPrefix === l.marketPrefix;
}

/** The listing's own currency, refused when the price the person was last shown is in another. */
function currencyOf({ listing, found }: OwnListing) {
  const shown = found?.row.price?.currency;
  if (listing.currency !== 'unknown' && shown !== undefined && shown !== listing.currency) {
    throw new ToolRefused(
      'currency_mismatch',
      `a listing kept in ${listing.currency} whose last search price is in ${shown}`,
      'Offer a watch without a target price, and say the store changed currency.',
    );
  }
  return listing.currency === 'unknown' ? null : listing.currency;
}

export function createWatch(deps: ToolDeps) {
  const { services, scope } = deps;
  const { watches } = services;
  return chatTool(deps, {
    name: 'create_watch',
    description:
      'Watches one listing already found for this person, only when they ask for it. With no target price the default drop alert applies. If the listing is already watched, returns that watch unchanged. The result shows what was stored; report that.',
    schema,
    sequential: true,
    async execute({ listing_id: id, target_price_minor: target }, { signal }) {
      const own = ownListing(services.db, scope.profileId, id);
      if (own === null) throw noSuchListing();
      if (scope.market === null) throw marketNotSet();
      const { listing } = own;
      if (!namedByItsAddress(listing)) {
        throw new ToolRefused(
          'listing_not_watchable',
          'a listing whose address alone does not name it, so a watch would follow another one',
          'Ask the person to choose the variant on the watch page, or to paste the link there.',
        );
      }
      const input = CreateWatchBody.parse({
        input: listing.url,
        targetPrice: target === null ? null : statedTarget(scope, target, currencyOf(own)),
      });
      const { created, watch } = watches.create(scope.profileId, input);
      if (created && !listing.gone) {
        try {
          await watches.runLookup(watch.id, signal);
        } catch (error) {
          // The watch is saved and its lookup stays due: the job runs it (S§2.9).
          services.onError?.(error, 'chat tool create_watch: lookup');
        }
      }
      const stored = watches.get(scope.profileId, watch.id);
      const role = stored.listings.find((l) => l.listingId === id)?.role ?? null;
      return {
        created,
        already_watched: !created,
        // A watch that was already there keeps its own rules: a target passed now is not stored.
        target_price_stored: created && target !== null,
        as_of: asOf(scope),
        listing: { listing_id: id, store: listing.host, role },
        watch: shownWatch(stored.watch),
      };
    },
  });
}
