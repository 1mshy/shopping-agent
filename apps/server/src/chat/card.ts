// The card of a proposal (S§5.7 "Chat tools"): what confirming it would store, beside the watch and
// the listings as they are now. Built by code from the stored proposal and from rows read at this
// moment, never from anything a model wrote. Titles, hosts and variant names are store-written text
// and go out as plain strings.
import type { Database } from '@agentic-dasher/db';
import type { ChatCardListing, ChatProposalCard, WatchDetail } from '@agentic-dasher/shared';
import { listingById, pinOf, variantsSeenOf } from '../sweep/rows.ts';
import { WatchError } from '../watches/service.ts';
import {
  asStored,
  changedSince,
  heldBy,
  type WatchBefore,
  type WatchHeld,
  type WatchProposal,
  type WatchUpdate,
  watchAt,
  watchable,
  watchOf,
  wouldHold,
} from './proposals.ts';
import type { ChatWatches } from './scope.ts';
import type { StoredProposal } from './store.ts';
import type { OwnListing, StoredReads } from './stored.ts';
import { ToolRefused } from './tools/common.ts';
import { saidOf } from './words.ts';

export interface CardReads {
  readonly db: Database;
  readonly stored: StoredReads;
  readonly watches: ChatWatches;
}

type Change = NonNullable<ChatProposalCard['change']>;
type Create = Extract<WatchProposal, { kind: 'create_watch' }>;

/** The proposal's own field aside, which the client has no use for. */
const held = ({ listingIds: _, ...rest }: WatchBefore): WatchHeld => rest;

/** The variant a listing follows, as the store names it: the last read's name, else the pin's. */
function variantOf(db: Database, listingId: number): string | null {
  const row = listingById(db, listingId);
  if (row === undefined) return null;
  const pin = pinOf(row);
  const seen = variantsSeenOf(row);
  const key = pin?.key ?? seen?.chosen;
  return seen?.seen.find((s) => s.key === key)?.label ?? pin?.label ?? null;
}

const tracked = ({ listings }: WatchDetail) => listings.filter((l) => l.role === 'tracked');

/**
 * What the watch would hold once a create is confirmed: a watch that already follows the listing at
 * its address stays as it is, whatever the proposal asks. Null when confirming would be refused for
 * the listing or for the watch there: the checks are apply.ts's own.
 */
function createWouldStore({ watches }: CardReads, p: Create, own: OwnListing | null) {
  try {
    const there = watchOf(watches, p.profileId, watchable(own).listing);
    if (there !== null) return held(heldBy(there));
  } catch (error) {
    if (error instanceof ToolRefused) return null;
    throw error;
  }
  const { targetPrice } = p;
  return asStored({ paused: false, targetPrice, dropBasisPoints: null, restock: false });
}

function createChange(reads: CardReads, p: Create): Change {
  const { profileId, listingId, targetPrice } = p;
  const own = reads.stored.listing(profileId, listingId);
  const listing: ChatCardListing | null = own && {
    listingId,
    host: own.listing.host,
    title: own.listing.title,
    variant: variantOf(reads.db, listingId),
    currency: own.listing.currency,
  };
  const follows = (watchId: number) =>
    heldBy(reads.watches.get(profileId, watchId)).listingIds.includes(listingId);
  const there = own === null ? undefined : watchAt(reads.watches, profileId, own.listing.url);
  return {
    kind: 'create_watch',
    targetPrice,
    wouldStore: createWouldStore(reads, p, own),
    listing,
    watchThere:
      there === undefined
        ? null
        : { watchId: there.id, status: there.status, tracksListing: follows(there.id) },
    followedBy: own?.watchIds.filter(follows) ?? [],
  };
}

function updateChange(p: WatchUpdate, now: WatchDetail | null): Change {
  return {
    kind: 'update_watch',
    watchId: p.watchId,
    wouldStore: wouldHold(p),
    before: held(p.before),
    now: now && {
      ...held(heldBy(now)),
      status: now.watch.status,
      name: now.watch.kind === 'query' ? now.watch.input : null,
      listings: now.listings
        .filter((l) => l.role === 'tracked')
        .map((l) => ({
          listingId: l.listingId,
          host: l.storeHost,
          title: l.title === '' ? null : l.title,
          variant: l.variant?.label ?? null,
          currency: l.currency,
        })),
    },
  };
}

function watchNow({ watches }: CardReads, p: WatchUpdate): WatchDetail | null {
  try {
    return watches.get(p.profileId, p.watchId);
  } catch (error) {
    if (error instanceof WatchError && error.code === 'not_found') return null;
    throw error;
  }
}

/** `held`: this process is applying the proposal now (the store's `holds`). */
export function cardOf(reads: CardReads, stored: StoredProposal, held: boolean): ChatProposalCard {
  const { proposal: p, state, createdAt, expiresAt, decidedAt } = stored;
  const now = p?.kind === 'update_watch' ? watchNow(reads, p) : null;
  return {
    ...saidOf(stored, held),
    state,
    createdAt,
    expiresAt,
    decidedAt,
    // As apply.ts decides it: a deleted watch is refused as deleted, whatever it held.
    stale:
      state === 'pending' &&
      p?.kind === 'update_watch' &&
      now !== null &&
      now.watch.status !== 'archived' &&
      changedSince(p, now),
    change:
      p === null ? null : p.kind === 'create_watch' ? createChange(reads, p) : updateChange(p, now),
  };
}
