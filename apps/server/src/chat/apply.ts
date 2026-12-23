// Applies a watch proposal a person confirmed (S§5.7 "Chat tools"): for the confirm route, never for a
// tool. It writes through the functions the UI's routes call, and checks again at this moment what
// may have changed since the proposal (`checkCreate` and `checkUpdate` in proposals.ts, which the
// card asks too): whose rows they are, that the watch would follow this listing or still holds what
// it held, the currency of the amount, and what the watch service itself would refuse. The amount
// is the one the person typed on the card and sent with the confirmation: no proposal holds one.
import {
  CreateWatchBody,
  type Money,
  UpdateWatchBody,
  type WatchView,
} from '@agentic-dasher/shared';
import { WatchError } from '../watches/service.ts';
import {
  type Answer,
  amountGiven,
  checkCreate,
  checkUpdate,
  createRows,
  sameMoney,
  type WatchCreate,
  WatchProposal,
  type WatchUpdate,
} from './proposals.ts';
import type { ApplyServices } from './scope.ts';
import { noSuchListing, noSuchWatch, refusalOf, type ToolRefused } from './tools/common.ts';

export type Applied =
  | {
      readonly ok: true;
      /** False when the listing was already watched (that watch is unchanged), and for an update. */
      readonly created: boolean;
      /**
       * Whether the watch, as it was written or left, holds the target price the person gave: false
       * when the listing was watched meanwhile with another target or none. Null when they gave none.
       */
      readonly targetPriceStored: boolean | null;
      /** The target price the watch holds, as it was written or left; null for none. */
      readonly targetPrice: Money | null;
      readonly watch: WatchView;
    }
  | { readonly ok: false; readonly refusal: ToolRefused['refusal'] };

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

function create(services: ApplyServices, p: WatchCreate, answer: Answer): Written {
  const { watches } = services;
  const { url } = checkCreate(p, createRows(services, p), watches, answer);
  const input = CreateWatchBody.parse({ input: url, targetPrice: amountGiven(p, answer) });
  return written(() => watches.create(p.profileId, input));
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

function update({ watches }: ApplyServices, proposal: WatchUpdate, answer: Answer): Written {
  const { profileId, watchId, paused, targetPrice: target } = proposal;
  checkUpdate(proposal, watches.get(profileId, watchId), answer);
  const amount = amountGiven(proposal, answer);
  const input = UpdateWatchBody.parse({
    ...(paused === null ? {} : { paused }),
    ...(target.change === 'clear' ? { targetPrice: null } : {}),
    // The other choice leaves the target out: the watch keeps the one it has.
    ...(amount === null ? {} : { targetPrice: amount }),
  });
  return { created: false, watch: written(() => watches.update(profileId, watchId, input)) };
}

/**
 * Writes what the person of `profileId` confirmed, or answers a refusal with nothing written.
 * `answer` is what they answered where the proposal asks for a target price; the confirm route has
 * checked that it is one to what is asked now (`answers`).
 * Another profile's proposal answers as an id that does not exist. `signal` is handed to the new
 * watch's lookup. Only an error raised before the write becomes a refusal: any other is thrown, and
 * then the watch may have been written.
 */
export async function applyProposal(
  services: ApplyServices,
  profileId: number,
  proposal: WatchProposal,
  { signal, answer }: { readonly signal: AbortSignal; readonly answer: Answer },
): Promise<Applied> {
  const p = WatchProposal.parse(proposal);
  let saved: Written;
  try {
    if (p.profileId !== profileId) {
      throw p.kind === 'create_watch' ? noSuchListing() : noSuchWatch();
    }
    saved = p.kind === 'create_watch' ? create(services, p, answer) : update(services, p, answer);
  } catch (error) {
    const refusal = refusalOf(error);
    if (refusal === null) throw error;
    return { ok: false, refusal };
  }
  const { created } = saved;
  const watch = created ? await lookedUp(services, profileId, saved.watch.id, signal) : saved.watch;
  const { targetPrice } = saved.watch.rules;
  const amount = amountGiven(p, answer);
  const targetPriceStored = amount === null ? null : sameMoney(amount, targetPrice);
  return { ok: true, created, targetPriceStored, targetPrice, watch };
}
