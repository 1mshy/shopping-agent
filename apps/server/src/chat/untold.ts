// Ids in what a turn is sent of which no record there says at which shop they are (S§5.7 "Chat run").
// The check accepts every id an earlier reply named, also once the row or the call that showed it is
// cut: "with that shop left out: {listing:57}" was accepted and showed the very shop. So code says
// beside the person's new message at which shop each of them is, and what of it must not be missed.
//
// Which ids a text or a record makes nameable is asked of the check itself (`knownIds`). An id that is
// in no message sent is in no list, though the check would accept it: the list brings nothing back.
//
// What a search made of a listing (its match, why it was set apart) is said only with the id of that
// search, and only where the search's own record or stub is sent, with what it looked for: its id alone
// can stand in a look at another listing or in a reply. A reply's pin names the search, and that need
// not be the one the reply was written from: a listing that no tool of its run showed and no earlier
// reply named is pinned to the newest search that holds it, which may have looked for another product.
// Told only that the XM4 it had rightly named was "another model", because a search for the XM5 found
// the same page, a model would take a true answer back. What the title states is read from the listing
// alone, whatever was looked for, and is said without a search.
//
// The list is made anew for each run and widens nothing. It holds no price, no time and no count. No
// watch and no proposal is in it, though on screen a watch's id shows the shop of the first listing it
// tracks, where it tracks one, and a proposal's card can show a shop.
import type { Carried } from './carried-fit.ts';
import { type HeadlinePin, headlinePin, type ListingPin } from './pins.ts';
import { knownIds, partsOf } from './reply.ts';
import type { ChatServices } from './scope.ts';
import type { StoredMessage } from './store.ts';
import type { StoredListing } from './stored.ts';
import { quotedText } from './tools/common.ts';
import { type Fields, unusual } from './unusual.ts';

/** The list at most, in UTF-8 bytes as it is sent; of what was named longest ago nothing is said then. */
export const UNTOLD_MAX_BYTES = 4 * 1024;

const SAYS =
  'Note from code: these ids stand above, and no record says at which shop they are. Beside one may stand what is out of the ordinary: condition, title_condition, page_gone, match, set_apart_because. The last two are what the search whose id is given with them (by_search or search_id) made of it; another search may have looked for another product.';
const NOT_ALL = 'There are more of which nothing is said here.';

/** The list's words for these messages, sent with these calls; null where every id's shop is told. */
export type Untold = (messages: readonly StoredMessage[], calls: Carried) => string | null;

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
type Condition = StoredListing['condition'];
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

export function untoldBy(
  { stored, search }: Pick<ChatServices, 'stored' | 'search'>,
  profileId: number,
): Untold {
  /** Read once a run; null of one that is not the profile's. */
  const listings = new Map<number, StoredListing | null>();
  const firsts = new Map<number, (HeadlinePin & { readonly condition: Condition }) | null>();

  /** All at once: each reading goes through the profile's searches. */
  function readListings(ids: readonly number[]): void {
    const unread = ids.filter((id) => !listings.has(id));
    const own = stored.ownListings(profileId, unread);
    for (const id of unread) listings.set(id, own.get(id)?.listing ?? null);
  }
  /** A search's first offer as its own row has it. */
  function readFirst(id: number): void {
    if (firsts.has(id)) return;
    const result = search.get(id)?.result ?? null;
    // A stored result may be one this version cannot read, as `headlinePin` has it.
    const top = result?.kind === 'ranked' ? result.result?.headline : null;
    const own = stored.ownsSearch(profileId, id);
    firsts.set(id, own ? { ...headlinePin(id, result), condition: top?.condition ?? 'new' } : null);
  }
  /**
   * Its shop, and what is out of the ordinary: of its page as stored now, and of what a search made of
   * it (`made`), the condition the search read included where it is known.
   */
  function offerOf(id: number, made: Fields, condition?: Condition): Fields | null {
    const listing = listings.get(id);
    return listing == null
      ? null
      : {
          store: quotedText('store', listing.host),
          ...unusual({ condition }, { condition: listing.condition, ...made }),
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
    const { offer, noneBecause, condition } = first;
    // Its listing's id is left out: named by that, the check may not know it.
    const headline =
      offer === null
        ? { none_because: noneBecause }
        : offerOf(offer.listingId, madeOf(offer.judged), condition);
    return headline && { search_id: id, headline };
  }

  return (messages, calls) => {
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
    for (let n = all.length; n > 0; n--) {
      const words = [SAYS, ...(n < all.length ? [NOT_ALL] : []), JSON.stringify(all.slice(0, n))];
      const text = words.join(' ');
      if (noteBytes(text) <= UNTOLD_MAX_BYTES) return text;
    }
    return null;
  };
}

/** What a note of code's takes in a message, as it is sent. */
export const noteBytes = (text: string | null): number =>
  text === null ? 0 : Buffer.byteLength(JSON.stringify({ type: 'text', text }), 'utf8') + 1;
