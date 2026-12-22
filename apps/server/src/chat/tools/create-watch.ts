// `create_watch`: proposes a watch on a stored listing of this profile (../proposals.ts); it writes
// no watch. The address is read from the listing's row when the person confirms; the model passes
// an id.
import { Id } from '@agentic-dasher/shared';
import { z } from 'zod';
import { listingCurrency, watchable, watchOf } from '../proposals.ts';
import {
  asOf,
  chatTool,
  marketNotSet,
  noSuchListing,
  quotedText,
  shownWatch,
  statedTarget,
  type ToolDeps,
} from './common.ts';
import { propose, rulesShown } from './propose.ts';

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

export function createWatch(deps: ToolDeps) {
  const { services, scope } = deps;
  return chatTool(deps, {
    name: 'create_watch',
    description:
      'Proposes a watch on one listing already found for this person, only when they ask for it. Nothing is stored until they confirm it on screen, so never say it is done. With no target price the default drop alert applies. If the listing is already watched, returns that watch unchanged.',
    schema,
    sequential: true,
    execute({ listing_id: id, target_price_minor: amount }) {
      const { profileId } = scope;
      const found = services.stored.listing(profileId, id);
      if (found === null) throw noSuchListing();
      if (scope.market === null) throw marketNotSet();
      const own = watchable(found);
      const { listing } = own;
      const targetPrice =
        amount === null ? null : statedTarget(scope, amount, listingCurrency(own));
      const existing = watchOf(services.watches, profileId, listing);
      if (existing !== null) {
        return {
          already_watched: true,
          // It keeps its own rules: a target passed now is neither stored nor proposed.
          target_price_stored: false,
          as_of: asOf(scope),
          watch: shownWatch(existing.watch),
        };
      }
      return propose(
        deps,
        { kind: 'create_watch', profileId, listingId: id, targetPrice },
        {
          listing_id: id,
          store: quotedText('store', listing.host),
          title: quotedText('title', listing.title),
          ...rulesShown(targetPrice),
        },
      );
    },
  });
}
