// What a stored reply was written from (S§5.7 "Chat run"): for each listing and headline it names, the
// rows a tool showed the model, by id. A pin holds no figure: price, currency, time and availability
// are read from the observation it names, a row nothing can change, so what a reply shows never
// moves under its words. What a search made of a listing is copied, since a stored result may change
// shape. Nothing in a pin is model text, and none is sent to the model.
//
// Of one listing, the last search's row and the last watch's read that were shown count, and of
// those two the newer price, a watch's on a tie. A listing no tool of this run showed keeps the pin
// of the newest earlier reply that names it; one with neither (`create_watch` gives an id and no
// price) is pinned from the stored rows as they are then, as `get_listing` would show them.
//
// The search in a pin is the one whose row that was, and may have looked for another product than the
// words speak of: code does not know which they mean. So where a price will be shown, the pin holds also
// what other searches of the profile said otherwise of the listing by then (`alsoJudged`), whether or not
// the model was shown it. It says nothing of the read, which stays the one above.
import { APART_REASONS, type ResultRow, TITLE_CONDITIONS } from '@agentic-dasher/core';
import { Id, type ListingPriceRead, MatchRelation } from '@agentic-dasher/shared';
import { z } from 'zod';
import type { StoredResult } from '../search/types.ts';
import type { ReplyPart } from './reply.ts';
import type { ChatServices } from './scope.ts';
import { readableRows } from './stored.ts';
import { otherwise } from './verdicts.ts';

/** What a search made of a listing. */
const Judged = z.strictObject({
  searchId: Id,
  /** The read that search judged, which may not be the one whose price was shown. */
  observationId: Id.nullable(),
  relation: MatchRelation,
  apart: z.enum(APART_REASONS).nullable(),
  titleCondition: z.enum(TITLE_CONDITIONS).nullable(),
});

const ListingPin = z.strictObject({
  listingId: Id,
  /** The read whose price was shown; null when what was shown had none. */
  observationId: Id.nullable(),
  /** The listing's row in the search that placed it; null when no search holds it. */
  judged: Judged.nullable(),
  /**
   * The other searches that said something else of it, newest first (`otherwise`). Absent where none
   * did, where no price is shown, and on a pin from before this was kept.
   */
  alsoJudged: z.array(Judged).readonly().optional(),
});
export type ListingPin = z.infer<typeof ListingPin>;

const HeadlinePin = z.strictObject({
  searchId: Id,
  offer: ListingPin.nullable(),
  /** Set exactly when there is no offer. */
  noneBecause: z.enum(['no_listings', 'none_qualifies', 'no_result']).nullable(),
});
export type HeadlinePin = z.infer<typeof HeadlinePin>;

/** `chat_message.refs_json` holds them as `pins`; a reply stored before there were any has none. */
export const ReplyPins = z.strictObject({
  listings: z.array(ListingPin).readonly(),
  headlines: z.array(HeadlinePin).readonly(),
});
export type ReplyPins = z.infer<typeof ReplyPins>;
export const NO_PINS: ReplyPins = { listings: [], headlines: [] };

/** A listing's row in a search of the profile's. */
export interface FoundRow {
  readonly searchId: number;
  readonly row: ResultRow;
}
/** What one tool result showed, after rows were left out to fit. */
export interface Shown {
  readonly rows: readonly FoundRow[];
  readonly watched: readonly {
    readonly listingId: number;
    readonly price: ListingPriceRead | null;
  }[];
  readonly headlines: readonly HeadlinePin[];
}
export interface ShownResult extends Shown {
  /** The result as the tool gave it. */
  readonly content: string;
}

/**
 * What the model was shown: a result the loop dropped (a deadline, a cancel) is in no record, so
 * what its tool noted does not count.
 */
export function shownTo(
  noted: readonly ShownResult[],
  results: readonly { readonly content: string; readonly isError: boolean }[],
): Shown {
  const seen = results.flatMap(
    (r) => (r.isError ? undefined : noted.find((n) => n.content === r.content)) ?? [],
  );
  return {
    rows: seen.flatMap((s) => s.rows),
    watched: seen.flatMap((s) => s.watched),
    headlines: seen.flatMap((s) => s.headlines),
  };
}

function judgedBy(found: FoundRow | null | undefined): ListingPin['judged'] {
  if (!found) return null;
  const { observationId, relation, apart, titleCondition } = found.row;
  const { searchId } = found;
  return { searchId, observationId, relation, apart, titleCondition: titleCondition ?? null };
}

/** The pin of a search's headline, or of why it has none. */
export function headlinePin(searchId: number, result: StoredResult | null): HeadlinePin {
  const rows = readableRows(result);
  if (result?.kind !== 'ranked' || rows === null) {
    return { searchId, offer: null, noneBecause: 'no_result' };
  }
  const { headline: top, noHeadline } = result.result;
  if (top === null) return { searchId, offer: null, noneBecause: noHeadline ?? 'no_result' };
  const { listingId, observationId } = top;
  const row = rows.find((r) => r.listingId === listingId);
  const judged = judgedBy(row && { searchId, row });
  return { searchId, offer: { listingId, observationId, judged }, noneBecause: null };
}

/** An earlier pin without what other searches said by then: that is made anew for each reply. */
const itsOwn = ({ alsoJudged: _, ...pin }: ListingPin): ListingPin => pin;

/** The read a price is taken from: the newer of the two that has one, a watch's on a tie. */
function readOf(row: ResultRow | undefined, watched: ListingPriceRead | null): number | null {
  const searchIsNewer = row?.price && watched && (row.observedAt ?? '') > watched.observedAt;
  if (watched?.effective && !searchIsNewer) return watched.observationId;
  return row?.observationId ?? null;
}

/** The listings, and the searches, a reply names, each once. */
export function namedIn(parts: readonly ReplyPart[]): { listings: number[]; headlines: number[] } {
  const listings = new Set<number>();
  const headlines = new Set<number>();
  for (const part of parts) {
    if (!('ref' in part)) continue;
    if (part.ref === 'headline') headlines.add(part.id);
    if (part.ref === 'listing' || part.ref === 'store' || part.ref === 'price')
      listings.add(part.id);
  }
  return { listings: [...listings], headlines: [...headlines] };
}

/** The pins of a reply that passed the check; `earlier`: those of the replies before it, in order. */
export function pinsOf(
  parts: readonly ReplyPart[],
  shown: Shown,
  earlier: readonly (ReplyPins | null)[],
  { stored, watches, search }: Pick<ChatServices, 'stored' | 'watches' | 'search'>,
  profileId: number,
): ReplyPins {
  const named = namedIn(parts);
  const before = earlier.flatMap((pins) => pins ?? []).reverse();
  const rowOf = (id: number) => shown.rows.findLast((r) => r.row.listingId === id);
  const watchedOf = (id: number) => shown.watched.findLast((w) => w.listingId === id);
  const carriedOf = (id: number) =>
    rowOf(id) || watchedOf(id)
      ? undefined
      : before.flatMap((pins) => pins.listings).find((pin) => pin.listingId === id);
  // What a search made of a listing is said also where only a watch's read was shown.
  const own = stored.ownListings(
    profileId,
    named.listings.filter((id) => !rowOf(id) && !carriedOf(id)),
  );
  const priced = new Set(
    parts.flatMap((part) => ('ref' in part && part.ref === 'price' ? [part.id] : [])),
  );
  const listings = named.listings.flatMap((listingId): ListingPin | readonly [] => {
    const carried = carriedOf(listingId);
    if (carried !== undefined) return itsOwn(carried);
    const row = rowOf(listingId);
    const watched = watchedOf(listingId);
    const its = own.get(listingId);
    const judged = judgedBy(row ?? its?.found);
    if (row || watched) {
      return { listingId, observationId: readOf(row?.row, watched?.price ?? null), judged };
    }
    if (its === undefined) return [];
    const [first] = its.watchIds;
    const follows = first === undefined ? [] : watches.get(profileId, first).listings;
    const price = follows.find((l) => l.listingId === listingId)?.price ?? null;
    return { listingId, observationId: readOf(its.found?.row, price), judged };
  });
  const headlines = named.headlines.flatMap((id) => {
    const pin =
      shown.headlines.findLast((h) => h.searchId === id) ??
      before.flatMap((pins) => pins.headlines).find((h) => h.searchId === id);
    if (pin !== undefined) return pin.offer ? { ...pin, offer: itsOwn(pin.offer) } : pin;
    return stored.ownsSearch(profileId, id) ? headlinePin(id, search.get(id)?.result ?? null) : [];
  });
  // Read once for all: each reading goes through every search of the profile.
  const byListing = stored.judged(profileId, [
    ...new Set([...priced, ...headlines.flatMap((h) => h.offer?.listingId ?? [])]),
  ]);
  /**
   * With what other searches say of it now. The store takes no pin that is not whole and true, and no
   * reply is to be lost for one of these: a row this version cannot read says nothing, and a read that
   * is not the listing's is not known.
   */
  function withOthers(pin: ListingPin): ListingPin {
    const { listingId, judged } = pin;
    const all = (byListing.get(listingId) ?? []).flatMap((v) => {
      const { searchId, observationId, match: relation, apart, titleCondition } = v;
      const made = { searchId, observationId, relation, apart, titleCondition };
      const { data } = Judged.safeParse(made);
      return data === undefined ? [] : [{ ...v, made: data }];
    });
    const others = otherwise(all, judged && { ...judged, match: judged.relation });
    if (others.length === 0) return pin;
    const reads = stored.observations(others.flatMap(({ made }) => made.observationId ?? []));
    const alsoJudged = others.map(({ made }) =>
      reads.get(made.observationId ?? 0)?.listingId === listingId
        ? made
        : { ...made, observationId: null },
    );
    return { ...pin, alsoJudged };
  }
  return {
    listings: listings.map((pin) => (priced.has(pin.listingId) ? withOthers(pin) : pin)),
    headlines: headlines.map((h) => (h.offer === null ? h : { ...h, offer: withOthers(h.offer) })),
  };
}
