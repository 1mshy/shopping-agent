// The card of a proposal (S§5.7 "Chat tools"): what confirming it would store, beside the watch and
// the listings as they are now. Built by code from the stored proposal and from rows read at this
// moment, never from anything a model wrote. Titles, hosts and variant names are store-written text
// and go out as plain strings.
import { checkWatchRules } from '@agentic-dasher/core';
import type { Database } from '@agentic-dasher/db';
import type { ChatCardListing, ChatProposalCard, WatchDetail } from '@agentic-dasher/shared';
import { listingById, pinOf, variantsSeenOf } from '../sweep/rows.ts';
import { WatchError } from '../watches/service.ts';
import { changedSince, heldBy, type WatchBefore, type WatchProposal } from './proposals.ts';
import type { ChatWatches } from './scope.ts';
import type { StoredProposal } from './store.ts';
import type { StoredReads } from './stored.ts';
import { saidOf } from './words.ts';

export interface CardReads {
  readonly db: Database;
  readonly stored: StoredReads;
  readonly watches: ChatWatches;
}

type Change = NonNullable<ChatProposalCard['change']>;
type Create = Extract<WatchProposal, { kind: 'create_watch' }>;
type Update = Extract<WatchProposal, { kind: 'update_watch' }>;

const held = ({ paused, targetPrice, dropBasisPoints, restock }: WatchBefore) => ({
  paused,
  targetPrice,
  dropBasisPoints,
  restock,
});

/** As the watch service would store it: with no rule left, its default drop. */
function stored(asked: WatchBefore) {
  const checked = checkWatchRules({ ...held(asked), cooldownSeconds: null });
  // Rules the service would refuse are shown as they are; confirming answers its refusal.
  return checked.ok ? held({ ...checked.rules, paused: asked.paused }) : held(asked);
}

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

function createChange(reads: CardReads, { profileId, listingId, targetPrice }: Create): Change {
  const own = reads.stored.listing(profileId, listingId);
  const listing: ChatCardListing | null = own && {
    listingId,
    host: own.listing.host,
    title: own.listing.title,
    variant: variantOf(reads.db, listingId),
    currency: own.listing.currency,
  };
  const follows = (watchId: number) =>
    tracked(reads.watches.get(profileId, watchId)).some((l) => l.listingId === listingId);
  return {
    kind: 'create_watch',
    wouldStore: stored({ paused: false, targetPrice, dropBasisPoints: null, restock: false }),
    listing,
    followedBy: own?.watchIds.filter(follows) ?? [],
  };
}

function updateChange(p: Update, now: WatchDetail | null): Change {
  const { before, watchId, paused, targetPrice: target } = p;
  return {
    kind: 'update_watch',
    watchId,
    wouldStore: stored({
      ...before,
      paused: paused ?? before.paused,
      targetPrice:
        target.change === 'set'
          ? target.price
          : target.change === 'clear'
            ? null
            : before.targetPrice,
    }),
    before: held(before),
    now: now && {
      ...held(heldBy(now)),
      status: now.watch.status,
      name: now.watch.kind === 'query' ? now.watch.input : null,
      listings: tracked(now).map((l) => ({
        listingId: l.listingId,
        host: l.storeHost,
        title: l.title === '' ? null : l.title,
        variant: l.variant?.label ?? null,
        currency: l.currency,
      })),
    },
  };
}

function watchNow({ watches }: CardReads, p: Update): WatchDetail | null {
  try {
    return watches.get(p.profileId, p.watchId);
  } catch (error) {
    if (error instanceof WatchError && error.code === 'not_found') return null;
    throw error;
  }
}

export function cardOf(reads: CardReads, stored: StoredProposal): ChatProposalCard {
  const { proposal: p, state, createdAt, expiresAt, decidedAt } = stored;
  const now = p?.kind === 'update_watch' ? watchNow(reads, p) : null;
  return {
    ...saidOf(stored),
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
      changedSince(p.before, now),
    change:
      p === null ? null : p.kind === 'create_watch' ? createChange(reads, p) : updateChange(p, now),
  };
}
