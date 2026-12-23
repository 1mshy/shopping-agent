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
import { WatchError } from '../watches/service.ts';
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

interface Written {
  readonly created: boolean;
  readonly watch: WatchView;
}

/**
 * Calls the watch service's write. Its refusals come before it writes, all but `not_found`: a create
 * looks for no watch, and an update's was read in this same tick, so that one can only be the
 * service reading back what it wrote. It is no refusal, which would say that nothing was written.
 */
function written<T>(write: () => T): T {
  try {
    return write();
  } catch (error) {
    if (!(error instanceof WatchError) || error.code !== 'not_found') throw error;
    throw new Error('a watch that may have been written cannot be read back', { cause: error });
  }
}

function create(
  { stored, watches }: ApplyServices,
  { profileId, listingId, targetPrice }: Extract<WatchProposal, { kind: 'create_watch' }>,
): Written {
  const own = watchable(stored.listing(profileId, listingId));
  watchOf(watches, profileId, own.listing);
  if (targetPrice !== null) sameCurrency(targetPrice, listingCurrency(own));
  const input = CreateWatchBody.parse({ input: own.listing.url, targetPrice });
  return written(() => watches.create(profileId, input));
}

/** The new watch's lookup, and the watch after it. */
async function lookedUp(
  { watches, onError }: ApplyServices,
  profileId: number,
  watchId: number,
  signal: AbortSignal,
): Promise<WatchView> {
  try {
    await watches.runLookup(watchId, signal);
  } catch (error) {
    // The watch is saved and its lookup stays due: the `watch-lookup` job runs it (S§2.9).
    onError?.(error, 'confirmed watch: lookup');
  }
  return watches.get(profileId, watchId).watch;
}

function update(
  { watches }: ApplyServices,
  proposal: Extract<WatchProposal, { kind: 'update_watch' }>,
): Written {
  const { profileId, watchId, paused, targetPrice: target } = proposal;
  const now = watches.get(profileId, watchId);
  // An archived watch is the service's to refuse, whatever else changed.
  if (now.watch.status !== 'archived') {
    if (changedSince(proposal, now)) {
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
  return { created: false, watch: written(() => watches.update(profileId, watchId, input)) };
}

/** Whether the proposal's target price is what the watch holds; null when it set none. */
function targetStored(p: WatchProposal, created: boolean): boolean | null {
  if (p.kind === 'update_watch') return p.targetPrice.change === 'set' ? true : null;
  return p.targetPrice === null ? null : created;
}

/**
 * Writes what the person of `profileId` confirmed, or answers a refusal with nothing written.
 * Another profile's proposal answers as an id that does not exist. `signal` is handed to the new
 * watch's lookup. Only an error raised before the write becomes a refusal: any other is thrown, and
 * then the watch may have been written.
 */
export async function applyProposal(
  services: ApplyServices,
  profileId: number,
  proposal: WatchProposal,
  { signal }: { readonly signal: AbortSignal },
): Promise<Applied> {
  const p = WatchProposal.parse(proposal);
  let saved: Written;
  try {
    if (p.profileId !== profileId) {
      throw p.kind === 'create_watch' ? noSuchListing() : noSuchWatch();
    }
    saved = p.kind === 'create_watch' ? create(services, p) : update(services, p);
  } catch (error) {
    const refusal = refusalOf(error);
    if (refusal === null) throw error;
    return { ok: false, refusal };
  }
  const { created } = saved;
  const watch = created ? await lookedUp(services, profileId, saved.watch.id, signal) : saved.watch;
  return { ok: true, created, targetPriceStored: targetStored(p, created), watch };
}
