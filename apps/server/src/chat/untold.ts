// Ids in what a turn is sent of which no record there says at which shop they are (S§5.7 "Chat run").
// The check accepts every id an earlier reply named, also once the row or the call that showed it is
// cut: "with that shop left out: {listing:57}" was accepted and showed the very shop. So code says
// beside the person's new message at which shop each of them is, and what of it must not be missed.
//
// Which ids a text or a record makes nameable is asked of the check itself (`knownIds`). An id that is
// in no message sent is in no list, though the check would accept it: the list brings nothing back.
//
// What a search made of a listing (its match, why it was set apart) is never said without what that
// search looked for. A reply's pin names a search, and that need not be the one the reply was written
// from: a listing that no tool of its run showed and no earlier reply named is pinned to the newest
// search that holds it, which may have looked for another product. Told only that the XM4 it had rightly
// named was "another model", because a search for the XM5 found the same page, a model would take a true
// answer back. So what the pin's search made of it is said with that search's id alone only where the
// search's own record or stub is sent, with its words. And of a listing a reply named, of which some
// search made something out of the ordinary, the list gives what every search made of it, each with what
// it looked for, by the rule of `get_listing` (verdicts.ts), unless the records say all of it. What the
// title states is read from the listing alone, whatever was looked for, and is said without a search.
//
// The condition is the one a read stated last, as `get_listing` says it. The list is made anew for each
// run and widens nothing: a search's id in `searches` stands under `by_search`. It holds no price and no
// time. No watch and no proposal is in it, though on screen a watch's id shows the shop of the first
// listing it tracks, where it tracks one, and a proposal's card can show a shop.
import { CARRIED_MAX_BYTES, CARRIED_MORE_BYTES, type Carried } from './carried-fit.ts';
import { type HeadlinePin, headlinePin, type ListingPin } from './pins.ts';
import { knownIds, partsOf } from './reply.ts';
import type { ChatServices } from './scope.ts';
import type { StoredMessage } from './store.ts';
import type { StoredListing } from './stored.ts';
import { quotedText } from './tools/common.ts';
import { type Fields, unusual } from './unusual.ts';
import { A_MATCH_IS, fewer, isOdd, newestOfEach, shownVerdict } from './verdicts.ts';

/** The list at most, in UTF-8 bytes as it is sent; of what was named longest ago nothing is said then. */
export const UNTOLD_MAX_BYTES = 4 * 1024;

const NO_SHOP = 'Note from code: these ids stand above, and no record says at which shop they are.';
/** In its place where `searches` stands beside one, whose shop a record can say. */
const NO_SHOP_OR_SEARCHES =
  'Note from code: these ids stand above, and of each no record says at which shop it is or, where searches stands beside it, what every search made of it.';
const SEARCHES = `searches is given of a listing that a reply above named. A match is ${A_MATCH_IS}`;
const SAYS =
  'Beside one may stand what is out of the ordinary: condition, title_condition, page_gone, match, set_apart_because. The last two are what the search whose id is given with them (by_search or search_id) made of it; another search may have looked for another product.';
const NOT_ALL = 'There are more of which nothing is said here.';
/** Where the searches of a listing had no room, if this has. */
const NO_ROOM =
  'Of some listings that a reply above named, what the searches made of them is left out for want of room: get_listing gives it.';

type ListFor = (messages: readonly StoredMessage[], calls: Carried) => string | null;
/** The list's words for these messages, sent with these calls; null where every id's shop is told. */
export type Untold = ListFor & {
  /** The same, and then what every search made of the listings that replies named, as far as it fits. */
  readonly withSearches: ListFor;
};

interface Named {
  readonly kind: 'listing' | 'search';
  readonly id: number;
}
const NEVER = { asked: () => false, counted: () => false };

const resultsOf = (calls: Carried, { id }: StoredMessage) =>
  (calls.get(id) ?? []).flatMap((m) => (m.role === 'tool_result' ? [m] : []));

/** The listings and searches that stand in these messages and their calls, the one named last at the end. */
function inView(messages: readonly StoredMessage[], calls: Carried): Named[] {
  const last = new Map<string, Named>();
  const note = (known: ReturnType<typeof knownIds>) => {
    for (const kind of ['listing', 'search'] as const) {
      for (const id of known[kind]) {
        last.delete(`${kind} ${id}`);
        last.set(`${kind} ${id}`, { kind, id });
      }
    }
  };
  for (const m of messages) {
    if (m.author !== 'assistant') continue;
    for (const result of resultsOf(calls, m)) note(knownIds([result], [], NEVER));
    for (const part of partsOf(m.text)) {
      if ('ref' in part) note(knownIds([], [`{${part.ref}:${part.id}}`], NEVER));
    }
  }
  return [...last.values()];
}

/** Whether these records say at which shop a listing is, or a search's first offer. */
function toldIn(messages: readonly StoredMessage[], calls: Carried): (named: Named) => boolean {
  const listings = new Set<unknown>();
  const firsts = new Map<unknown, unknown>();
  for (const { content } of messages.flatMap((m) => resultsOf(calls, m))) {
    JSON.parse(content, (_key, value) => {
      if (typeof value?.store === 'string') listings.add(value.listing_id);
      if (value?.headline) firsts.set(value.search_id, value.headline.listing_id);
      return value;
    });
  }
  return ({ kind, id }) =>
    kind === 'listing'
      ? listings.has(id)
      : firsts.has(id) && (firsts.get(id) == null || listings.has(firsts.get(id)));
}

type Judged = ListingPin['judged'];
const madeOf = (judged: Judged): Fields =>
  judged === null
    ? {}
    : {
        title_condition: judged.titleCondition,
        match: judged.relation,
        set_apart_because: judged.apart,
      };

/**
 * What the replies among these that name a listing were pinned to: what a search made of it, or null
 * where they do not all say the same, or one of them says nothing.
 */
function pinnedIn(messages: readonly StoredMessage[]): (listingId: number) => Judged {
  const replies = messages.flatMap((m) =>
    m.author === 'assistant'
      ? [{ pins: m.pins?.listings ?? [], names: knownIds([], [m.text], NEVER).listing }]
      : [],
  );
  return (id) => {
    const [first = null, ...rest] = replies
      .filter(({ names }) => names.has(id))
      .map(({ pins }) => pins.find((p) => p.listingId === id)?.judged ?? null);
    const same = JSON.stringify(madeOf(first));
    return rest.every((one) => JSON.stringify(madeOf(one)) === same) ? first : null;
  };
}

/** The matches these records say with what the search looked for, each as its listing and its search. */
function judgedIn(messages: readonly StoredMessage[], calls: Carried): ReadonlySet<string> {
  const said = new Set<string>();
  for (const { content } of messages.flatMap((m) => resultsOf(calls, m))) {
    const v = JSON.parse(content);
    for (const s of v.searches ?? []) said.add(`${v.listing_id} ${s.by_search}`);
    // The call above a search's record has its words. A first offer is an exact one.
    if (v.search_id === undefined) continue;
    for (const x of [...(v.listings ?? []), ...(v.other_offers ?? []), v.headline ?? {}]) {
      said.add(`${x.listing_id} ${v.search_id}`);
    }
  }
  return said;
}

/** The list as it is sent. */
function textOf(all: readonly Fields[], isCut: boolean, noRoom = false): string | null {
  if (all.length === 0) return noRoom ? `Note from code: ${NO_ROOM}` : null;
  const more = all.some((e) => 'searches' in e);
  const says = more ? [NO_SHOP_OR_SEARCHES, SAYS, SEARCHES] : [NO_SHOP, SAYS];
  const cuts = [...(isCut ? [NOT_ALL] : []), ...(noRoom ? [NO_ROOM] : [])];
  return [...says, ...cuts, JSON.stringify(all)].join(' ');
}

/** An entry with these searches, without a match of its own that one of them says. */
function withThese(entry: Fields, searches: readonly Fields[], leftOut: number): Fields {
  const { match, set_apart_because: apart, by_search: by, ...rest } = entry;
  const said = searches.some(
    (s) => s.by_search === by && s.match === (match ?? 'exact') && s.set_apart_because === apart,
  );
  return {
    ...(said ? rest : entry),
    searches,
    ...(leftOut > 0 ? { searches_left_out: leftOut } : {}),
  };
}

export function untoldBy(
  { stored, search }: Pick<ChatServices, 'stored' | 'search'>,
  profileId: number,
): Untold {
  /** Read once a run; null of one that is not the profile's. */
  const listings = new Map<number, StoredListing | null>();
  const firsts = new Map<number, HeadlinePin | null>();
  const judged = new Map<number, ReturnType<typeof newestOfEach>>();

  /** All at once: each reading goes through the profile's searches. */
  function readListings(ids: readonly number[]): void {
    const unread = ids.filter((id) => !listings.has(id));
    const own = stored.ownListings(profileId, unread);
    const stated = stored.lastStated([...own.keys()]);
    for (const id of unread) {
      const its = own.get(id)?.listing;
      const condition = stated.get(id)?.condition ?? its?.condition ?? 'unknown';
      listings.set(id, its ? { ...its, condition } : null);
    }
  }
  /** The searches that `get_listing` would give of each, by the same rule. */
  function readJudged(ids: readonly number[]): void {
    const unread = ids.filter((id) => !judged.has(id));
    const all = stored.judged(profileId, unread);
    for (const id of unread) judged.set(id, newestOfEach(all.get(id) ?? []));
  }
  /** A search's first offer as its own row has it. */
  function readFirst(id: number): void {
    if (firsts.has(id)) return;
    const own = stored.ownsSearch(profileId, id);
    firsts.set(id, own ? headlinePin(id, search.get(id)?.result ?? null) : null);
  }
  /**
   * Its shop, and what is out of the ordinary: of its page as stored now, with the condition a read
   * stated last, and of what a search made of it (`made`).
   */
  function offerOf(id: number, made: Fields): Fields | null {
    const listing = listings.get(id);
    return listing == null
      ? null
      : {
          store: quotedText('store', listing.host),
          ...unusual({}, { condition: listing.condition, ...made }),
          // As its row is now, so not `_then`.
          ...(listing.gone ? { page_gone: true } : {}),
        };
  }
  /** `searches`: the ids of those whose own record or stub is sent. */
  function entryOf(
    { kind, id }: Named,
    pinned: (listingId: number) => Judged,
    searches: ReadonlySet<number>,
  ): Fields | null {
    if (kind === 'listing') {
      const pin = pinned(id);
      const told = pin !== null && searches.has(pin.searchId);
      const its = offerOf(id, told ? madeOf(pin) : { title_condition: pin?.titleCondition });
      const judged = its !== null && ('match' in its || 'set_apart_because' in its);
      return its && { listing_id: id, ...its, ...(judged ? { by_search: pin?.searchId } : {}) };
    }
    const first = firsts.get(id);
    if (first == null) return null;
    const { offer, noneBecause } = first;
    // Its listing's id is left out: named by that, the check may not know it.
    const headline =
      offer === null
        ? { none_because: noneBecause }
        : offerOf(offer.listingId, madeOf(offer.judged));
    return headline && { search_id: id, headline };
  }

  /** The entries that fit, and whether some did not. */
  function entriesFor(messages: readonly StoredMessage[], calls: Carried) {
    const told = toldIn(messages, calls);
    const searches = new Set<number>(
      messages.flatMap((m) => resultsOf(calls, m)).map((m) => JSON.parse(m.content).search_id),
    );
    const named = inView(messages, calls).filter((one) => !told(one));
    for (const { kind, id } of named) if (kind === 'search') readFirst(id);
    readListings(
      named.flatMap(({ kind, id }) =>
        kind === 'listing' ? [id] : (firsts.get(id)?.offer?.listingId ?? []),
      ),
    );
    const pinned = pinnedIn(messages);
    const all = named
      .reverse()
      .map((one) => entryOf(one, pinned, searches))
      .filter((one) => one !== null);
    // At the bound the ones named longest ago go.
    let n = all.length;
    while (n > 0 && noteBytes(textOf(all.slice(0, n), n < all.length)) > UNTOLD_MAX_BYTES) n--;
    return { entries: all.slice(0, n), isCut: n < all.length };
  }
  const list: ListFor = (messages, calls) => {
    const { entries, isCut } = entriesFor(messages, calls);
    return textOf(entries, isCut);
  };

  /**
   * The list above is fixed first. Then, of each listing that a reply names, the one named last first:
   * what the searches made of it, where one made something out of the ordinary of it and the records do
   * not say all of it. Fewer of them, or none, where they do not fit in the list's bound, or in what
   * the calls with their room and this list may take together. That there are none of one is said last,
   * where that still fits, so that it costs none of them their place.
   */
  const withSearches: ListFor = (messages, calls) => {
    const { entries, isCut } = entriesFor(messages, calls);
    const size = Buffer.byteLength(JSON.stringify([...calls.values()].flat()), 'utf8');
    const room = Math.min(UNTOLD_MAX_BYTES, CARRIED_MAX_BYTES + CARRIED_MORE_BYTES - size);
    const byReplies = inView(messages, new Map()).filter(({ kind }) => kind === 'listing');
    const ids = byReplies.map(({ id }) => id).reverse();
    readJudged(ids);
    const said = judgedIn(messages, calls);
    let all = entries;
    let silent = false;
    for (const id of ids) {
      const { kept = [], leftOut = 0 } = judged.get(id) ?? {};
      const searches = kept.map(shownVerdict).map(({ match_decided_by: _, ...its }) => its);
      if (!searches.some(isOdd) || kept.every((v) => said.has(`${id} ${v.searchId}`))) continue;
      const at = all.findIndex((e) => e.listing_id === id);
      const fits = fewer(searches)
        .map((some) => {
          const less = leftOut + searches.length - some.length;
          const entry = withThese(all[at] ?? { listing_id: id }, some, less);
          return at < 0 ? [...all, entry] : all.with(at, entry);
        })
        .find((next) => noteBytes(textOf(next, isCut)) <= room);
      if (fits === undefined) silent = true;
      else all = fits;
    }
    const full = textOf(all, isCut, silent);
    return noteBytes(full) <= room ? full : textOf(all, isCut);
  };
  return Object.assign(list, { withSearches });
}

/** What a note of code's takes in a message, as it is sent. */
export const noteBytes = (text: string | null): number =>
  text === null ? 0 : Buffer.byteLength(JSON.stringify({ type: 'text', text }), 'utf8') + 1;
