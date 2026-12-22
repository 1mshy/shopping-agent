// The card of a proposal (S§5.7 "Chat tools"): what was suggested and what confirming it now would
// store or be refused for, beside the watch and the listings as they are now. Built by code from the
// stored proposal and from rows read at this moment, never from anything a model wrote. Titles,
// hosts and variant names are store-written text and go out as plain strings.
import type { Database } from '@agentic-dasher/db';
import type { ChatCardListing, ChatProposalCard, WatchDetail } from '@agentic-dasher/shared';
import { listingById, pinOf, variantsSeenOf } from '../sweep/rows.ts';
import { WatchError, type WatchService } from '../watches/service.ts';
import {
  asStored,
  type CreateRows,
  checkCreate,
  checkUpdate,
  createRows,
  heldBy,
  type WatchBefore,
  type WatchCreate,
  type WatchHeld,
  type WatchUpdate,
  wouldHold,
} from './proposals.ts';
import type { ChatWatches } from './scope.ts';
import type { StoredProposal } from './store.ts';
import type { StoredReads } from './stored.ts';
import { noSuchWatch, refusalOf } from './tools/common.ts';
import { saidOf } from './words.ts';

export interface CardReads {
  readonly db: Database;
  readonly stored: StoredReads;
  readonly watches: ChatWatches & Pick<WatchService, 'market'>;
}

type Change = NonNullable<ChatProposalCard['change']>;
/** What a card shows of a change, and the code confirming it would be refused with now, or null. */
interface Read {
  readonly change: Change | null;
  readonly wouldRefuse: string | null;
}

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

/** The code a check of proposals.ts refuses with, the one apply.ts would answer; null for none. */
function codeOf(check: () => void): string | null {
  try {
    check();
    return null;
  } catch (error) {
    const refusal = refusalOf(error);
    if (refusal === null) throw error;
    return refusal.code;
  }
}

/**
 * What the watch would hold once a create is confirmed: a watch that already follows the listing at
 * its address stays as it is, whatever the proposal asks.
 */
const createWouldStore = ({ targetPrice }: WatchCreate, { there }: CreateRows): WatchHeld =>
  there === null
    ? asStored({ paused: false, targetPrice, dropBasisPoints: null, restock: false })
    : held(heldBy(there));

function readCreate(reads: CardReads, p: WatchCreate, pending: boolean): Read {
  const { profileId, listingId, targetPrice } = p;
  const rows = createRows(reads, p);
  const { own, there } = rows;
  const wouldRefuse = pending ? codeOf(() => checkCreate(p, rows, reads.watches)) : null;
  const listing: ChatCardListing | null = own && {
    listingId,
    host: own.listing.host,
    title: own.listing.title,
    variant: variantOf(reads.db, listingId),
    currency: own.listing.currency,
    gone: own.listing.gone,
  };
  const follows = (watch: WatchDetail) => heldBy(watch).listingIds.includes(listingId);
  const change: Change = {
    kind: 'create_watch',
    targetPrice,
    wouldStore: pending && wouldRefuse === null ? createWouldStore(p, rows) : null,
    listing,
    watchThere: there && {
      watchId: there.watch.id,
      status: there.watch.status,
      tracksListing: follows(there),
    },
    followedBy: own?.watchIds.filter((id) => follows(reads.watches.get(profileId, id))) ?? [],
  };
  return { change, wouldRefuse };
}

function watchNow({ watches }: CardReads, p: WatchUpdate): WatchDetail | null {
  try {
    return watches.get(p.profileId, p.watchId);
  } catch (error) {
    if (error instanceof WatchError && error.code === 'not_found') return null;
    throw error;
  }
}

function readUpdate(reads: CardReads, p: WatchUpdate, pending: boolean): Read {
  const now = watchNow(reads, p);
  const wouldRefuse = pending
    ? codeOf(() => {
        if (now === null) throw noSuchWatch();
        checkUpdate(p, now);
      })
    : null;
  const change: Change = {
    kind: 'update_watch',
    watchId: p.watchId,
    suggested: { paused: p.paused, targetPrice: p.targetPrice },
    wouldStore: pending && wouldRefuse === null ? wouldHold(p) : null,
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
          gone: l.gone !== null,
        })),
    },
  };
  return { change, wouldRefuse };
}

/** `held`: this process is applying the proposal now (the store's `holds`). */
export function cardOf(reads: CardReads, stored: StoredProposal, held: boolean): ChatProposalCard {
  const { proposal: p, state, createdAt, expiresAt, decidedAt } = stored;
  const pending = state === 'pending';
  const { change, wouldRefuse }: Read =
    p === null
      ? { change: null, wouldRefuse: null }
      : p.kind === 'create_watch'
        ? readCreate(reads, p, pending)
        : readUpdate(reads, p, pending);
  return {
    ...saidOf(stored, held, wouldRefuse),
    state,
    createdAt,
    expiresAt,
    decidedAt,
    wouldRefuse,
    stale: wouldRefuse === 'watch_changed',
    change,
  };
}
