// Watch proposals (S§5.7 "Chat tools"): what `create_watch` and `update_watch` record in place of a
// write. A model's request is not a person's decision: one reply can hold forty calls, and results
// carry titles stores wrote. So the tools check a request and propose it, a person confirms it on
// screen, and only then does apply.ts write it. The checks both sides make are here, and so is what a
// confirmation is refused for (`checkCreate`, `checkUpdate`): apply.ts asks it before it writes,
// card.ts to say beforehand what confirming would answer.
import { checkWatchRules, normaliseWatchInput } from '@agentic-dasher/core';
import {
  DropBasisPoints,
  Id,
  type MinorUnitCurrency,
  Money,
  type WatchDetail,
} from '@agentic-dasher/shared';
import { z } from 'zod';
import { storefrontOf } from '../search/store.ts';
import { WatchError, type WatchService } from '../watches/service.ts';
import type { ChatWatches } from './scope.ts';
import type { OwnListing, StoredListing, StoredReads } from './stored.ts';
import { marketNotSet, noCurrencyYet, noSuchListing, ToolRefused } from './tools/common.ts';

/** A stored proposal is parsed with this before it is applied. `profileId` is the run's own. */
export const WatchProposal = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('create_watch'),
    profileId: Id,
    listingId: Id,
    /** Null: no target, so the default drop rule. */
    targetPrice: Money.nullable(),
  }),
  z.strictObject({
    kind: z.literal('update_watch'),
    profileId: Id,
    watchId: Id,
    /** Null: left as it is. */
    paused: z.boolean().nullable(),
    targetPrice: z.discriminatedUnion('change', [
      z.strictObject({ change: z.literal('keep') }),
      z.strictObject({ change: z.literal('clear') }),
      z.strictObject({ change: z.literal('set'), price: Money }),
    ]),
    /** What the watch held when this was proposed: applied only while it still does. */
    before: z.strictObject({
      paused: z.boolean(),
      targetPrice: Money.nullable(),
      dropBasisPoints: DropBasisPoints.nullable(),
      restock: z.boolean(),
      /**
       * The listings it tracked, by id: compared when a target price is set (`changedSince`). Absent
       * in a proposal stored before this was recorded, which is then not compared on it.
       */
      listingIds: z.array(Id).optional(),
    }),
  }),
]);
export type WatchProposal = z.infer<typeof WatchProposal>;
export type WatchCreate = Extract<WatchProposal, { kind: 'create_watch' }>;
export type WatchUpdate = Extract<WatchProposal, { kind: 'update_watch' }>;
export type WatchBefore = WatchUpdate['before'];
/** What a watch holds that a proposal can change or its card shows. */
export type WatchHeld = Omit<WatchBefore, 'listingIds'>;

/**
 * What a proposed update can change or its card shows, and the listings the watch tracks. No price a
 * check reads is in it, and no check changes which listings those are: a person does (another
 * variant, an exclusion), and so does a lookup that runs again (it links one, or demotes one it
 * linked before).
 */
export function heldBy({ watch: { status, rules }, listings }: WatchDetail) {
  const { targetPrice, dropBasisPoints, restock } = rules;
  const tracked = listings.filter((l) => l.role === 'tracked').map((l) => l.listingId);
  return {
    paused: status === 'paused',
    targetPrice,
    dropBasisPoints,
    restock,
    listingIds: tracked,
  } satisfies WatchBefore;
}

export const sameMoney = (a: Money | null, b: Money | null): boolean =>
  a?.amountMinor === b?.amountMinor && a?.currency === b?.currency;

function sameHeld(a: WatchHeld, b: WatchHeld): boolean {
  return (
    a.paused === b.paused &&
    sameMoney(a.targetPrice, b.targetPrice) &&
    a.dropBasisPoints === b.dropBasisPoints &&
    a.restock === b.restock
  );
}

/**
 * Whether the watch changed since the update was proposed: it holds other values or, for a proposal
 * that sets a target price, a listing it tracked then is no longer tracked, or it tracked none then
 * and tracks one now. One added beside others is no change: the target applies to it as any target
 * on the watch does.
 */
export function changedSince({ before, targetPrice }: WatchUpdate, watch: WatchDetail): boolean {
  const now = heldBy(watch);
  const { listingIds: then } = before;
  const others =
    then !== undefined &&
    (then.length === 0
      ? now.listingIds.length > 0
      : then.some((id) => !now.listingIds.includes(id)));
  return !sameHeld(now, before) || (targetPrice.change === 'set' && others);
}

/**
 * What a watch asked to hold these would hold: with no rule left, the service's default drop. Rules
 * the service would refuse are answered as they are: `checkCreate` and `checkUpdate` refuse them.
 */
export function asStored(asked: WatchHeld): WatchHeld {
  const { paused, targetPrice, dropBasisPoints, restock } = asked;
  const rules = { targetPrice, dropBasisPoints, restock };
  const checked = checkWatchRules({ ...rules, cooldownSeconds: null });
  if (!checked.ok) return { paused, ...rules };
  const { cooldownSeconds: _, ...kept } = checked.rules;
  return { paused, ...kept };
}

/** What the watch would hold once the update is applied to what it held. */
export function wouldHold({ before, paused, targetPrice: target }: WatchUpdate): WatchHeld {
  const { listingIds: _, ...held } = before;
  const targetPrice =
    target.change === 'set' ? target.price : target.change === 'clear' ? null : held.targetPrice;
  return asStored({ ...held, paused: paused ?? held.paused, targetPrice });
}

/** Whether the update asks for something the watch did not hold already. */
export const changesWatch = (p: WatchUpdate): boolean => !sameHeld(wouldHold(p), p.before);

/** The profile has as many proposals waiting for the person as it may (store.ts); none was kept. */
export class ProposalsFull extends Error {
  override name = 'ProposalsFull';
}

/** Where a run's proposals wait for the person: the chat store's `proposalsFor`. */
export interface ProposalStore {
  /**
   * Keeps the proposal, unconfirmed, and returns its id. A throw means it was not kept:
   * `ProposalsFull` when too many wait already.
   */
  add(proposal: WatchProposal): number;
}

/** Proposals one run may make; the next is refused. */
export const MAX_PROPOSALS = 5;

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

const notWatchable = (saw: string) =>
  new ToolRefused(
    'listing_not_watchable',
    saw,
    'Ask the person to choose the variant on the watch page, or to paste the link there.',
  );

/** The profile's listing, refused when it is not one or its address does not name it. */
export function watchable(own: OwnListing | null): OwnListing {
  if (own === null) throw noSuchListing();
  if (!namedByItsAddress(own.listing)) {
    throw notWatchable(
      'a listing whose address alone does not name it, so a watch would follow another one',
    );
  }
  return own;
}

/** The profile's watch at an address, whatever it tracks: the one `create` answers with there. */
function watchAt(watches: ChatWatches, profileId: number, url: string): WatchDetail | null {
  const there = watches.list(profileId).find((w) => w.kind === 'product' && w.input === url);
  return there === undefined ? null : watches.get(profileId, there.id);
}

/**
 * The profile's watch at the listing's address, when it tracks the listing; null when there is no
 * watch there. Refused when the watch there does not track it (the person switched its variant, or
 * excluded the listing): the watch service would answer with that watch as if it were this one's.
 * A watch just saved, whose queued lookup has not linked the listing yet, says so instead.
 */
export function watchOf(
  watches: ChatWatches,
  profileId: number,
  listing: StoredListing,
): WatchDetail | null {
  const there = watchAt(watches, profileId, listing.url);
  if (there !== null) mustTrack(there, listing);
  return there;
}

/** Refuses a watch at the listing's address that does not track the listing. */
function mustTrack({ watch, listings }: WatchDetail, { id }: StoredListing): void {
  const tracked = listings.filter((l) => l.role === 'tracked');
  if (tracked.some((l) => l.listingId === id)) return;
  if (watch.lookup?.state === 'queued' && !listings.some((l) => l.listingId === id)) {
    throw new ToolRefused(
      'watch_lookup_pending',
      'a watch already saved at this address, whose listing has not been looked up yet',
      'Say the watch is there and still being set up (a paused one waits until it is resumed), and to try again shortly.',
    );
  }
  throw notWatchable(
    tracked.length > 0
      ? 'a watch already at this address, which follows another listing'
      : 'a watch already at this address, which does not follow this listing',
  );
}

/** The listing's own currency, refused when the price the person was last shown is in another. */
export function listingCurrency({ listing, found }: OwnListing): MinorUnitCurrency | null {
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

/** The watch's currency; before its first read, the one its tracked listings all have. */
export function watchCurrency({ watch, listings }: WatchDetail): MinorUnitCurrency | null {
  if (watch.currency !== null) return watch.currency;
  const tracked = listings.filter((l) => l.role === 'tracked').map((l) => l.currency);
  const [first] = tracked;
  return first === undefined || first === 'unknown' || tracked.some((c) => c !== first)
    ? null
    : first;
}

function sameCurrency(price: Money, now: MinorUnitCurrency | null): void {
  if (now === null) throw noCurrencyYet();
  if (now !== price.currency) {
    throw new ToolRefused(
      'currency_mismatch',
      `a target price in ${price.currency} where prices are now in ${now}`,
      'Ask the person for a target price in the currency the store uses now.',
    );
  }
}

/** The watch service's own validation of the rules it would be asked to store. */
function validRules(rules: Parameters<typeof checkWatchRules>[0]): void {
  const checked = checkWatchRules(rules);
  if (!checked.ok) throw new WatchError(checked.refusal, 'rules the watch service does not take');
}

/** What a create is decided on: the listing, and the watch at its address, whatever that tracks. */
export interface CreateRows {
  readonly own: OwnListing | null;
  readonly there: WatchDetail | null;
}

export function createRows(
  { stored, watches }: { readonly stored: StoredReads; readonly watches: ChatWatches },
  { profileId, listingId }: WatchCreate,
): CreateRows {
  const own = stored.listing(profileId, listingId);
  return { own, there: own && watchAt(watches, profileId, own.listing.url) };
}

/**
 * Throws the refusal confirming the create would answer now, and writes nothing. The listing it
 * would watch otherwise. The order is the watch service's own: a watch already there is answered
 * before the market is asked for.
 */
export function checkCreate(
  { targetPrice }: WatchCreate,
  { own: found, there }: CreateRows,
  { market }: Pick<WatchService, 'market'>,
): StoredListing {
  const own = watchable(found);
  if (there !== null) mustTrack(there, own.listing);
  if (targetPrice !== null) sameCurrency(targetPrice, listingCurrency(own));
  validRules({ targetPrice, dropBasisPoints: null, restock: false, cooldownSeconds: null });
  if (there === null && market() === null) throw marketNotSet();
  return own.listing;
}

/** Throws the refusal confirming the update would answer with the watch as it is now. */
export function checkUpdate(p: WatchUpdate, now: WatchDetail): void {
  const { rules, status, cooldownSeconds } = now.watch;
  // A deleted watch is refused as deleted, whatever else changed.
  if (status === 'archived') throw new WatchError('archived', 'an archived watch cannot change');
  if (changedSince(p, now)) {
    throw new ToolRefused(
      'watch_changed',
      'a watch that was changed after this was proposed; nothing was stored',
      'Show the person the watch as it is now, and ask whether they still want the change.',
    );
  }
  const { targetPrice: target } = p;
  if (target.change === 'keep') return;
  if (target.change === 'set') sameCurrency(target.price, watchCurrency(now));
  const targetPrice = target.change === 'set' ? target.price : null;
  validRules({ ...rules, targetPrice, cooldownSeconds });
}
