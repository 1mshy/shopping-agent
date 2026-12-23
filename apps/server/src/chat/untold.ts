// Ids a reply may name though no record that is sent says at which shop they are (S§5.7 "Chat run").
// The check accepts every id an earlier reply named, also once the row or the call that showed it is
// cut: "with that shop left out: {listing:57}" was accepted and showed the very shop. So code says
// beside the person's new message what each of them is: its shop, and what of it must not be missed.
//
// What the check accepts is asked of the check itself (`knownIds`). The list is made anew from the
// stored rows for each run and widens nothing: an id in it is one that may be named already. It holds
// no price, no time and no count. A watch is in no list: its id is of no one shop.
import { headlinePin } from './pins.ts';
import { knownIds } from './reply.ts';
import type { ChatServices } from './scope.ts';
import { quotedText } from './tools/common.ts';
import { type Fields, unusual } from './unusual.ts';

/** The list at most, in UTF-8 bytes as it is sent; of what was named longest ago nothing is said then. */
export const UNTOLD_MAX_BYTES = 4 * 1024;

const SAYS =
  'Note from code: these can still be named by id, and no record here says at which shop they are. What is out of the ordinary stands beside each.';
const NOT_ALL = 'There are more of which nothing is said here.';

type Result = { readonly content: string; readonly isError: boolean };
/** The list's words for these results, or null where they say of every id at which shop it is. */
export type Untold = (results: readonly Result[]) => string | null;

/** The listings these results give a shop of, and the first offer of each search they give one of. */
function toldIn(results: readonly Result[]) {
  const listings = new Set<unknown>();
  const firsts = new Map<unknown, unknown>();
  for (const { content } of results) {
    JSON.parse(content, (_key, value) => {
      if (typeof value?.store === 'string') listings.add(value.listing_id);
      if (value?.headline) firsts.set(value.search_id, value.headline.listing_id);
      return value;
    });
  }
  const search = (id: number) =>
    firsts.has(id) && (firsts.get(id) == null || listings.has(firsts.get(id)));
  return { listing: (id: number) => listings.has(id), search };
}

export function untoldBy(
  { stored, search }: Pick<ChatServices, 'stored' | 'search'>,
  profileId: number,
  earlierReplies: readonly string[],
): Untold {
  const never = { asked: () => false, counted: () => false };
  /** What is said of each, null of one that is not to be found: read once a run. */
  const listings = new Map<number, Fields | null>();
  const searches = new Map<number, Fields | null>();

  function readListings(ids: readonly number[]): void {
    const own = stored.ownListings(profileId, ids);
    for (const id of ids) {
      const its = own.get(id);
      const row = its?.found?.row;
      const judged = {
        condition: row?.condition,
        match: row?.relation,
        set_apart_because: row?.apart,
      };
      listings.set(
        id,
        its === undefined
          ? null
          : {
              listing_id: id,
              store: quotedText('store', its.listing.host),
              ...unusual({ condition: its.listing.condition }, judged),
              // As its row is now, so not `_then`.
              ...(its.listing.gone ? { page_gone: true } : {}),
            },
      );
    }
  }
  function firstOffer(id: number): Fields | null {
    if (!stored.ownsSearch(profileId, id)) return null;
    const { offer, noneBecause } = headlinePin(id, search.get(id)?.result ?? null);
    if (offer === null) return { search_id: id, headline: { none_because: noneBecause } };
    if (!listings.has(offer.listingId)) readListings([offer.listingId]);
    const its = listings.get(offer.listingId);
    if (its == null) return null;
    // Its listing's id is left out: named by that, the check may not know it.
    const { listing_id: _, ...headline } = its;
    return { search_id: id, headline };
  }

  return (results) => {
    const known = knownIds(results, earlierReplies, never);
    const told = toldIn(results);
    const named = [...known.listing].filter((id) => !told.listing(id));
    readListings(named.filter((id) => !listings.has(id)));
    const firsts = [...known.search].filter((id) => !told.search(id));
    for (const id of firsts) if (!searches.has(id)) searches.set(id, firstOffer(id));
    // The newest named first: at the bound the oldest go.
    const all = [
      ...named.reverse().map((id) => listings.get(id)),
      ...firsts.reverse().map((id) => searches.get(id)),
    ].filter((one) => one != null);
    if (all.length === 0) return null;
    for (let n = all.length; ; n--) {
      const words = [SAYS, ...(n < all.length ? [NOT_ALL] : []), JSON.stringify(all.slice(0, n))];
      const text = words.join(' ');
      if (n === 0 || noteBytes(text) <= UNTOLD_MAX_BYTES) return n === 0 ? null : text;
    }
  };
}

/** What a note of code's takes in a message, as it is sent. */
export const noteBytes = (text: string | null): number =>
  text === null ? 0 : Buffer.byteLength(JSON.stringify({ type: 'text', text }), 'utf8') + 1;
