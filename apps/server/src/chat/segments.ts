// A stored reply as a client gets it (S§5.7 "Chat run"): the model's checked words, and what each
// placeholder stands for, filled from the profile's stored rows as they are now. A price is a stored
// read with its time, so one filled later may be newer than the reply; the time says so.
import type { ChatPriceRead, ChatSegment, ConversationProposal } from '@agentic-dasher/shared';
import type { SearchService } from '../search/types.ts';
import { WatchError } from '../watches/service.ts';
import { partsOf, type ReplyPart } from './reply.ts';
import type { ChatWatches } from './scope.ts';
import type { StoredProposal } from './store.ts';
import type { OwnListing, StoredListing, StoredReads } from './stored.ts';
import { rowsOf } from './stored.ts';

export interface SegmentReads {
  readonly stored: StoredReads;
  readonly watches: ChatWatches;
  readonly search: Pick<SearchService, 'get'>;
}

const named = ({ id, title, host }: StoredListing) => ({ listingId: id, title, host });

/** Fills the replies of one conversation of the profile's, whose proposals these are. */
export function segmentReader(
  reads: SegmentReads,
  profileId: number,
  proposals: readonly StoredProposal[],
): (reply: string) => ChatSegment[] {
  const { stored, watches, search } = reads;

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
    if (result?.kind !== 'ranked') {
      return { kind: 'headline', searchId, offer: null, noneBecause: 'no_result' };
    }
    const { headline: top, noHeadline } = result.result;
    const listing = top && stored.listings([top.listingId]).get(top.listingId);
    if (!top || !listing) {
      return { kind: 'headline', searchId, offer: null, noneBecause: noHeadline ?? 'no_result' };
    }
    const row = rowsOf(result.result).find((r) => r.listingId === top.listingId);
    const offer = { ...named(listing), price: top.price, readAt: row?.observedAt ?? null };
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
    const own = stored.listing(profileId, id);
    if (own === null) return null;
    if (ref === 'listing') return { kind: 'listing', ...named(own.listing) };
    if (ref === 'store') return { kind: 'store', listingId: id, host: own.listing.host };
    return { kind: 'price', listingId: id, ...lastPrice(own) };
  }

  // One read per reference of a conversation, however often its replies repeat it.
  const seen = new Map<string, ChatSegment>();
  return (reply) =>
    partsOf(reply).map((part) => {
      if ('text' in part) return { kind: 'text', text: part.text };
      const key = `${part.ref}:${part.id}`;
      const segment = seen.get(key) ??
        filled(part) ?? { kind: 'missing', of: part.ref, id: part.id };
      seen.set(key, segment);
      return segment;
    });
}

/** The state of a proposal as a conversation lists it. */
export const shownProposal = ({ id, state }: StoredProposal): ConversationProposal => ({
  id,
  state,
});
