// A stored reply as a client gets it (S§5.7 "Chat run"): the model's checked words, and what each
// placeholder stands for, filled from the profile's stored rows as they are now. A price is a stored
// read with its time, so one filled later may be newer than the reply; the time says so. It is never
// bare: with it go the title, shop and condition of its own listing, and what the search that placed
// that listing says of it.
import { type ResultRow, titleConditionOf } from '@agentic-dasher/core';
import type {
  ChatPriced,
  ChatPriceRead,
  ChatReferenceKind,
  ChatSegment,
  ConversationProposal,
} from '@agentic-dasher/shared';
import type { SearchService } from '../search/types.ts';
import { WatchError } from '../watches/service.ts';
import { partsOf, type ReplyPart } from './reply.ts';
import type { ChatWatches } from './scope.ts';
import type { StoredProposal } from './store.ts';
import type { OwnListing, StoredListing, StoredReads } from './stored.ts';
import { readableRows } from './stored.ts';

export interface SegmentReads {
  readonly stored: StoredReads;
  readonly watches: ChatWatches;
  readonly search: Pick<SearchService, 'get'>;
}

const OF_LISTING: ReadonlySet<ChatReferenceKind> = new Set(['listing', 'store', 'price']);

const named = ({ id, title, host }: StoredListing) => ({ listingId: id, title, host });

/**
 * A price with what it is a price of; `row` is the listing's in the search that placed it. The class
 * its title carries is the row's first: the search read the page's title of that day, and the stored
 * one is the first any read gave. The stored title still speaks where the row says nothing, since
 * one a watch read later can carry a class no search has seen.
 */
const priced = (
  listing: StoredListing,
  row: ResultRow | undefined,
  read: ChatPriceRead,
): ChatPriced => ({
  ...named(listing),
  condition: listing.condition,
  titleCondition:
    row?.titleCondition ?? (listing.title === null ? null : titleConditionOf(listing.title)),
  relation: row?.relation ?? null,
  availability: row?.availability ?? null,
  apart: row?.apart ?? null,
  gone: listing.gone,
  ...read,
});

/**
 * Fills the replies of one conversation of the profile's, whose proposals these are. The listings
 * they name are looked up here, all at once: each look goes through the profile's stored searches.
 */
export function segmentsOf(
  reads: SegmentReads,
  profileId: number,
  proposals: readonly StoredProposal[],
  replies: readonly string[],
): ChatSegment[][] {
  const { stored, watches, search } = reads;
  const parts = replies.map(partsOf);
  const listingIds = parts
    .flat()
    .flatMap((p) => ('ref' in p && OF_LISTING.has(p.ref) ? [p.id] : []));
  const own = stored.ownListings(profileId, [...new Set(listingIds)]);

  function watchOf(id: number) {
    try {
      return watches.get(profileId, id);
    } catch (error) {
      if (error instanceof WatchError && error.code === 'not_found') return null;
      throw error;
    }
  }

  /** The newer of the price its newest search read and the one its watches show. */
  function lastPrice({ listing, found, watchIds }: OwnListing): ChatPriceRead {
    const none: ChatPriceRead = { price: null, readAt: null };
    const searched = found?.row.price
      ? { price: found.row.price, readAt: found.row.observedAt }
      : none;
    const [first] = watchIds;
    const read = first === undefined ? undefined : watchOf(first);
    const watched = read?.listings.find((l) => l.listingId === listing.id)?.price;
    if (!watched?.effective || (searched.readAt ?? '') > watched.observedAt) return searched;
    return { price: watched.effective, readAt: watched.observedAt };
  }

  function headline(searchId: number): ChatSegment | null {
    if (!stored.ownsSearch(profileId, searchId)) return null;
    const result = search.get(searchId)?.result;
    const rows = readableRows(result);
    if (result?.kind !== 'ranked' || rows === null) {
      return { kind: 'headline', searchId, offer: null, noneBecause: 'no_result' };
    }
    const { headline: top, noHeadline } = result.result;
    const listing = top && stored.listings([top.listingId]).get(top.listingId);
    if (!top || !listing) {
      return { kind: 'headline', searchId, offer: null, noneBecause: noHeadline ?? 'no_result' };
    }
    // Its own search's row, not the newest: the price is that search's, and so is what it asked for.
    const row = rows.find((r) => r.listingId === top.listingId);
    const offer = priced(listing, row, { price: top.price, readAt: row?.observedAt ?? null });
    return { kind: 'headline', searchId, offer, noneBecause: null };
  }

  function watch(watchId: number): ChatSegment | null {
    const detail = watchOf(watchId);
    if (detail === null) return null;
    const { kind, input, status } = detail.watch;
    const l = detail.listings.find((x) => x.role === 'tracked');
    return {
      kind: 'watch',
      watchId,
      name: kind === 'query' ? input : null,
      status,
      listing: l
        ? { listingId: l.listingId, title: l.title === '' ? null : l.title, host: l.storeHost }
        : null,
    };
  }

  function proposal(proposalId: number): ChatSegment | null {
    const p = proposals.find((x) => x.id === proposalId);
    if (p === undefined) return null;
    return { kind: 'proposal', proposalId, change: p.proposal?.kind ?? null, state: p.state };
  }

  function filled({ ref, id }: Extract<ReplyPart, { ref: unknown }>): ChatSegment | null {
    if (ref === 'headline') return headline(id);
    if (ref === 'watch') return watch(id);
    if (ref === 'proposal') return proposal(id);
    const its = own.get(id);
    if (its === undefined) return null;
    const { listing, found } = its;
    if (ref === 'listing') return { kind: 'listing', ...named(listing) };
    if (ref === 'store') return { kind: 'store', listingId: id, host: listing.host };
    return { kind: 'price', ...priced(listing, found?.row, lastPrice(its)) };
  }

  // One read per reference of a conversation, however often its replies repeat it.
  const seen = new Map<string, ChatSegment>();
  return parts.map((reply) =>
    reply.map((part) => {
      if ('text' in part) return { kind: 'text', text: part.text };
      const key = `${part.ref}:${part.id}`;
      const segment = seen.get(key) ??
        filled(part) ?? { kind: 'missing', of: part.ref, id: part.id };
      seen.set(key, segment);
      return segment;
    }),
  );
}

/** The state of a proposal as a conversation lists it. */
export const shownProposal = ({ id, state }: StoredProposal): ConversationProposal => ({
  id,
  state,
});
