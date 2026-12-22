// Applies a watch proposal a person confirmed (S§5.7 "Chat tools"): for the confirm route, never for a
// tool. It writes through the functions the UI's routes call, and checks again at this moment what
// may have changed since the proposal: whose rows they are, that the watch would follow this
// listing or still holds what it held, and the currency of the amount. The amount itself is not checked against the
// conversation again: the person confirmed the amount shown.
import {
  CreateWatchBody,
  type MinorUnitCurrency,
  type Money,
  UpdateWatchBody,
  type WatchView,
} from '@agentic-dasher/shared';
import {
  changedSince,
  listingCurrency,
  WatchProposal,
  watchable,
  watchCurrency,
  watchOf,
} from './proposals.ts';
import type { ApplyServices } from './scope.ts';
import {
  noCurrencyYet,
  noSuchListing,
  noSuchWatch,
  refusalOf,
  ToolRefused,
} from './tools/common.ts';

export type Applied =
  | {
      readonly ok: true;
      /** False when the listing was already watched (that watch is unchanged), and for an update. */
      readonly created: boolean;
      /**
       * Whether the proposal's target price is what was stored; false when the listing was already
       * watched. Null when the proposal set none.
       */
      readonly targetPriceStored: boolean | null;
      readonly watch: WatchView;
    }
  | { readonly ok: false; readonly refusal: ToolRefused['refusal'] };

function sameCurrency(price: Money, now: MinorUnitCurrency | null): Money {
  if (now === null) throw noCurrencyYet();
  if (now !== price.currency) {
    throw new ToolRefused(
      'currency_mismatch',
      `a target price in ${price.currency} where prices are now in ${now}`,
      'Ask the person for a target price in the currency the store uses now.',
    );
  }
  return price;
}

async function create(
  services: ApplyServices,
  proposal: Extract<WatchProposal, { kind: 'create_watch' }>,
  signal: AbortSignal,
): Promise<Extract<Applied, { ok: true }>> {
  const { stored, watches } = services;
  const { profileId, listingId, targetPrice } = proposal;
  const own = watchable(stored.listing(profileId, listingId));
  watchOf(watches, profileId, own.listing);
  if (targetPrice !== null) sameCurrency(targetPrice, listingCurrency(own));
  const input = CreateWatchBody.parse({ input: own.listing.url, targetPrice });
  const { created, watch } = watches.create(profileId, input);
  if (created) {
    try {
      await watches.runLookup(watch.id, signal);
    } catch (error) {
      // The watch is saved and its lookup stays due: the `watch-lookup` job runs it (S§2.9).
      services.onError?.(error, 'confirmed watch: lookup');
    }
  }
  return {
    ok: true,
    created,
    targetPriceStored: targetPrice === null ? null : created,
    watch: watches.get(profileId, watch.id).watch,
  };
}

function update(
  { watches }: ApplyServices,
  proposal: Extract<WatchProposal, { kind: 'update_watch' }>,
): Extract<Applied, { ok: true }> {
  const { profileId, watchId, paused, targetPrice: target } = proposal;
  const now = watches.get(profileId, watchId);
  // An archived watch is the service's to refuse, whatever else changed.
  if (now.watch.status !== 'archived') {
    if (changedSince(proposal.before, now.watch)) {
      throw new ToolRefused(
        'watch_changed',
        'a watch that was changed after this was proposed; nothing was stored',
        'Show the person the watch as it is now, and ask whether they still want the change.',
      );
    }
    if (target.change === 'set') sameCurrency(target.price, watchCurrency(now));
  }
  const input = UpdateWatchBody.parse({
    ...(paused === null ? {} : { paused }),
    ...(target.change === 'clear' ? { targetPrice: null } : {}),
    ...(target.change === 'set' ? { targetPrice: target.price } : {}),
  });
  return {
    ok: true,
    created: false,
    targetPriceStored: target.change === 'set' ? true : null,
    watch: watches.update(profileId, watchId, input),
  };
}

/**
 * Writes what the person of `profileId` confirmed, or answers a refusal with nothing written.
 * Another profile's proposal answers as an id that does not exist. `signal` is handed to the new
 * watch's lookup. An error that is not a refusal is thrown.
 */
export async function applyProposal(
  services: ApplyServices,
  profileId: number,
  proposal: WatchProposal,
  { signal }: { readonly signal: AbortSignal },
): Promise<Applied> {
  try {
    const p = WatchProposal.parse(proposal);
    if (p.profileId !== profileId) {
      throw p.kind === 'create_watch' ? noSuchListing() : noSuchWatch();
    }
    return p.kind === 'create_watch' ? await create(services, p, signal) : update(services, p);
  } catch (error) {
    const refusal = refusalOf(error);
    if (refusal === null) throw error;
    return { ok: false, refusal };
  }
}
