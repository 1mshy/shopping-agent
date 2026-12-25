// A stored reply as a client gets it (S§5.7 "Chat run"): the model's checked words, and what each
// placeholder stands for. A price and a headline are filled from the rows the reply is pinned to
// (pins.ts), so they stay what they were when it was checked; what is so today stands apart, under
// `now`. A price is never bare: with it go the title and shop of its own listing, and what the
// search that placed that listing says of it, then what others had said otherwise by then, each with
// that search's id. A watch, a proposal and a listing's name are shown as they are now. What a search
// looked for, and its counts, are read from its own row, which is not written again once the search
// has ended.
import type {
  ChatJudged,
  ChatPriced,
  ChatRead,
  ChatSegment,
  Condition,
  ConversationProposal,
} from '@agentic-dasher/shared';
import type { SearchService } from '../search/types.ts';
import { WatchError } from '../watches/service.ts';
import { type ListingPin, namedIn, type ReplyPins } from './pins.ts';
import { partsOf, type ReplyPart } from './reply.ts';
import type { ChatWatches } from './scope.ts';
import { countsOf } from './slots.ts';
import type { StoredProposal } from './store.ts';
import { readableRows, type StoredListing, type StoredReads } from './stored.ts';

export interface SegmentReads {
  readonly stored: StoredReads;
  readonly watches: ChatWatches;
  readonly search: Pick<SearchService, 'get'>;
}

/** A reply as stored; `pins` is null on one stored before there were any. */
export interface PinnedReply {
  readonly text: string;
  readonly pins: ReplyPins | null;
}

const nameOf = ({ id, title, host }: StoredListing) => ({ listingId: id, title, host });
const NOT_KEPT = { kept: false, read: null, judged: null } as const;

/**
 * Fills the replies of one conversation of the profile's, whose proposals these are; `searchIds` are
 * the searches its runs started, and `chosen` says of which the model chose the words (slots.ts). Every
 * row is looked up by its id: no search is looked through.
 */
export function segmentsOf(
  reads: SegmentReads,
  profileId: number,
  proposals: readonly StoredProposal[],
  replies: readonly PinnedReply[],
  searchIds: readonly number[],
  chosen: (searchId: number, query: string) => boolean,
): ChatSegment[][] {
  const { stored, watches, search } = reads;
  const all = replies.map(({ text, pins }) => ({ parts: partsOf(text), pins }));
  const pinned = all.flatMap(({ pins }) =>
    pins === null
      ? []
      : [...pins.listings, ...pins.headlines.flatMap(({ offer }) => (offer === null ? [] : offer))],
  );
  const listings = stored.listings(pinned.map((pin) => pin.listingId));
  const observations = stored.observations(pinned.flatMap((pin) => pin.observationId ?? []));
  const unpinned = stored.ownAmong(
    profileId,
    all.flatMap(({ parts, pins }) => (pins === null ? namedIn(parts).listings : [])),
    searchIds,
  );

  /** Reads a thing once, however often the replies name it. */
  function once<T>(read: (id: number) => T): (id: number) => T {
    const seen = new Map<number, { readonly value: T }>();
    return (id) => {
      const got = seen.get(id) ?? { value: read(id) };
      seen.set(id, got);
      return got.value;
    };
  }
  const rowsOfSearch = once((id) => readableRows(search.get(id)?.result) ?? []);
  const ownSearch = once((id) => (stored.ownsSearch(profileId, id) ? search.get(id) : null));
  const countsOfSearch = once((id) => countsOf(ownSearch(id)));

  /** As the search that made this read has it: an observation's own row does not say. */
  function conditionOf({ listingId, observationId, judged }: ListingPin): Condition | null {
    if (judged === null || observationId === null) return null;
    const row = rowsOfSearch(judged.searchId).find((r) => r.listingId === listingId);
    return row?.observationId === observationId ? row.condition : null;
  }

  function readOf(pin: ListingPin): ChatRead | null {
    const read = observations.get(pin.observationId ?? 0);
    return read?.listingId === pin.listingId
      ? {
          price: read.price,
          readAt: read.readAt,
          availability: read.availability,
          condition: conditionOf(pin),
        }
      : null;
  }

  function priced(listing: StoredListing, pin: ListingPin): ChatPriced {
    const { judged, alsoJudged, observationId } = pin;
    const of = ({ observationId: by, ...said }: NonNullable<ListingPin['judged']>): ChatJudged => ({
      ...said,
      sameRead: by !== null && by === observationId,
    });
    return {
      ...{ ...nameOf(listing), kept: true, read: readOf(pin), judged: judged && of(judged) },
      ...(alsoJudged && { alsoJudged: alsoJudged.map(of) }),
      now: { gone: listing.gone },
    };
  }

  function headline(searchId: number, pins: ReplyPins | null): ChatSegment | null {
    const none = { kind: 'headline', searchId, offer: null } as const;
    if (pins === null) {
      return stored.ownsSearch(profileId, searchId) ? { ...none, noneBecause: 'not_kept' } : null;
    }
    const pin = pins.headlines.find((h) => h.searchId === searchId);
    if (pin === undefined) return null;
    const listing = pin.offer && listings.get(pin.offer.listingId);
    if (!pin.offer || !listing) return { ...none, noneBecause: pin.noneBecause ?? 'no_result' };
    return { ...none, offer: priced(listing, pin.offer), noneBecause: null };
  }

  const watch = once((watchId): ChatSegment | null => {
    let detail: ReturnType<ChatWatches['get']>;
    try {
      detail = watches.get(profileId, watchId);
    } catch (error) {
      if (error instanceof WatchError && error.code === 'not_found') return null;
      throw error;
    }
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
  });

  function proposal(proposalId: number): ChatSegment | null {
    const p = proposals.find((x) => x.id === proposalId);
    if (p === undefined) return null;
    return { kind: 'proposal', proposalId, change: p.proposal?.kind ?? null, state: p.state };
  }

  function filled(
    { ref, id }: Extract<ReplyPart, { ref: unknown }>,
    pins: ReplyPins | null,
  ): ChatSegment | null {
    if (ref === 'headline') return headline(id, pins);
    if (ref === 'watch') return watch(id);
    if (ref === 'proposal') return proposal(id);
    if (ref === 'asked') {
      const name = ownSearch(id)?.input ?? null;
      if (name === null) return null;
      return { kind: chosen(id, name) ? 'chosen' : 'asked', searchId: id, name };
    }
    if (ref === 'shops' || ref === 'qualified' || ref === 'found') {
      const counts = countsOfSearch(id);
      return counts === null ? null : { kind: 'count', of: ref, searchId: id, count: counts[ref] };
    }
    const pin = pins?.listings.find((p) => p.listingId === id);
    const listing = pins === null ? unpinned.get(id) : pin && listings.get(id);
    if (listing === undefined) return null;
    if (ref === 'listing') return { kind: 'listing', ...nameOf(listing) };
    if (ref === 'store') return { kind: 'store', listingId: id, host: listing.host };
    if (pin !== undefined) return { kind: 'price', ...priced(listing, pin) };
    return { kind: 'price', ...nameOf(listing), ...NOT_KEPT, now: { gone: listing.gone } };
  }

  return all.map(({ parts, pins }) =>
    parts.map((part) => {
      if ('text' in part) return { kind: 'text', text: part.text };
      return filled(part, pins) ?? { kind: 'missing', of: part.ref, id: part.id };
    }),
  );
}

/** The state of a proposal as a conversation lists it. */
export const shownProposal = ({ id, state }: StoredProposal): ConversationProposal => ({
  id,
  state,
});
