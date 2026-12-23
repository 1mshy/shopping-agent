// `create_watch`: proposes a watch on a stored listing of this profile (../proposals.ts); it writes
// no watch. The address is read from the listing's row when the person confirms; the model passes
// an id, and whether to ask for a target price. The amount is never its to pass: the person types it
// on the card.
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
  type ToolDeps,
} from './common.ts';
import { propose, rulesShown, targetAsked } from './propose.ts';

const schema = z.strictObject({
  listing_id: Id.describe('The listing to watch: an id from a search or get_listing.'),
  target_price: z
    .enum(['none', 'ask'])
    .describe(
      '"ask" when the person wants an alert at a price: they type the amount on screen, whatever they wrote here. "none" when they do not.',
    ),
});

export function createWatch(deps: ToolDeps) {
  const { services, scope } = deps;
  return chatTool(deps, {
    name: 'create_watch',
    description:
      'Proposes a watch on one listing already found for this person, only when they ask for it. Nothing is stored until they confirm it on screen, so never say it is done. No amount can be passed: the person types it there. With none the default drop alert applies. A listing already watched returns that watch unchanged.',
    schema,
    sequential: true,
    execute({ listing_id: id, target_price: target }) {
      const { profileId } = scope;
      const found = services.stored.listing(profileId, id);
      if (found === null) throw noSuchListing();
      if (scope.market === null) throw marketNotSet();
      const own = watchable(found);
      const { listing } = own;
      const existing = watchOf(services.watches, profileId, listing);
      if (existing !== null) {
        return {
          // It keeps its own rules: no target price is asked for.
          already_watched: true,
          as_of: asOf(scope),
          watch: shownWatch(existing.watch),
        };
      }
      const without = rulesShown(null);
      const rules = target === 'ask' ? targetAsked(listingCurrency(own), without) : without;
      const targetPrice = target === 'ask' ? target : null;
      return propose(
        deps,
        { kind: 'create_watch', profileId, listingId: id, targetPrice },
        {
          listing_id: id,
          store: quotedText('store', listing.host),
          title: quotedText('title', listing.title),
          ...rules,
        },
      );
    },
  });
}
