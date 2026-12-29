// What a later turn is given of earlier calls beyond their records and stubs (S§5.7 "Chat run"), in a
// room of its own. Those are fixed first, as though there were no more to give, and nothing here takes
// anything from them: inside their 16 KiB it cost right answers the rows they rest on (replayed, P2-8d-f5).
//
// In this order, the newest call first in each, while the room lasts:
// 1. of a listing looked at, what every search made of it, in place of what the newest one did;
// 2. calls that did not fit even as stubs, as stubs, none before one that does not fit;
// 3. to a search's stub, the listings that replies named;
// 4. to a search's stub, the next offer at another shop.
//
// And once the list of ids for this turn (untold.ts) is made too, what it leaves of the room goes to
// facts that change with time (`withFacts`), so that they take nothing from it either:
// 5. of a listing looked at, its stock at the listing's own level, with the time it was read;
// 6. to a search's stub, the condition and the stock of its first offer, and once all have them its match.
//
// More calls in view can make the list of ids whose shop no record tells (untold.ts) longer, which is
// paid from this room too, or drop an id from it whose shop is told now. What is not given is whatever
// would take a word of that list away that then stands in no record.
import type { Message } from '@agentic-dasher/llm';
import {
  asSent,
  CARRIED_MAX_BYTES,
  CARRIED_MORE_BYTES,
  CARRIED_RESULT_MAX_BYTES,
  type Carried,
  type CarriedCut,
  CONDITION,
  type Made,
  sayOlder,
  unsayOlder,
} from './carried-fit.ts';
import { noteBytes } from './untold.ts';
import type { Fields } from './unusual.ts';

type Result = Extract<Message, { role: 'tool_result' }>;

const resultsIn = (calls: Carried): Result[] =>
  [...calls.values()].flat().flatMap((m) => (m.role === 'tool_result' ? [m] : []));
const read = (result: Result): Fields => JSON.parse(result.content);
const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value), 'utf8');
const listOf = (value: unknown): Fields[] => (Array.isArray(value) ? value : []);

/** These calls, the result of one of them written anew. */
const rewritten = (calls: Carried, callId: string, value: Fields): Carried =>
  new Map(
    [...calls].map(([id, all]) => [
      id,
      all.map((m) =>
        m.role === 'tool_result' && m.callId === callId
          ? { ...m, content: JSON.stringify(value) }
          : m,
      ),
    ]),
  );

/** The ids of the list that `untold` makes, each with what it says of them. */
const entriesOf = (list: string | null): Fields[] =>
  list === null ? [] : JSON.parse(list.slice(list.indexOf('[{')));

/** What these records say of listings, each by the search that says it where one does. */
function sayingsIn(calls: Carried): Fields[] {
  return resultsIn(calls).flatMap((result) => {
    const v = read(result);
    const { search_id: by, headline, listing_id } = v;
    if (by !== undefined) {
      const rows = [...listOf(v.listings), ...listOf(v.other_offers)];
      return [...rows, ...(headline ? [{ ...headline, first: true }] : [])].map((x) => ({
        ...x,
        by,
      }));
    }
    const made = [...listOf(v.searches), ...(v.last_search ? [v.last_search as Fields] : [])];
    return listing_id === undefined
      ? listOf(v.watches).map((w) => ({ ...(w.first_tracked_listing as Fields | null) }))
      : [v, ...made.map((m) => ({ ...m, listing_id, by: m.by_search ?? m.search_id }))];
  });
}

/** Whether all that `list` said is said by `now`, the list for these calls, or by their records. */
function allSaid(list: readonly Fields[], now: readonly Fields[], calls: Carried): boolean {
  const gone = (field: string, value: unknown, by: unknown, said: readonly Fields[]) =>
    !said.some(
      (s) =>
        // The list names a condition as stated last, which is what one named as of then is.
        (s[field] === value || (field === 'condition' && s[CONDITION.asOfThen] === value)) &&
        (s.by === by || !['match', 'set_apart_because'].includes(field)),
    );
  let sayings: readonly Fields[] | null = null;
  return list.every(({ listing_id: listing, search_id: search, by_search, headline, ...its }) => {
    const entry = now.find((e) => e.listing_id === listing && e.search_id === search);
    const same = (field: string, value: unknown) =>
      (search === undefined ? entry : (entry?.headline as Fields | undefined))?.[field] === value;
    const lost = Object.entries((headline as Fields | undefined) ?? its).filter(
      ([field, value]) => !same(field, value),
    );
    if (lost.length === 0) return true;
    sayings ??= sayingsIn(calls);
    const first = sayings.find((s) => s.by === search && s.first === true);
    const id = search === undefined ? listing : first?.listing_id;
    const said = [...sayings.filter((s) => s.listing_id === id), ...(first ? [first] : [])];
    return !lost.some(([field, value]) => gone(field, value, by_search ?? search, said));
  });
}

/**
 * These calls with what more fits: `calls` and `cut` are the records and stubs as they are fixed, and
 * `made` what they were cut from, by answer, the oldest first. `untold`: the list for given calls.
 */
export function withMore(
  answers: readonly { readonly id: number; readonly made: readonly Made[] }[],
  calls: Carried,
  cut: CarriedCut,
  untold: (calls: Carried) => string | null,
): { readonly calls: Carried; readonly cut: CarriedCut } {
  const all = answers.flatMap(({ id, made }) => made.map((one) => ({ at: id, one })));
  const shorts = new Map(all.map(({ one }) => [one.call.id, one.short]));
  const list = untold(calls);
  const said = entriesOf(list);
  const room = bytes([...calls.values()].flat()) + noteBytes(list) + CARRIED_MORE_BYTES;
  let now = calls;
  const give = (next: Carried): boolean => {
    const more = untold(next);
    const fits = bytes([...next.values()].flat()) + noteBytes(more) <= room;
    if (!fits || !allSaid(said, entriesOf(more), next)) return false;
    now = next;
    return true;
  };

  for (const result of resultsIn(calls).reverse()) {
    shorts
      .get(result.callId)
      ?.searches?.(read(result))
      .some((v) => bytes(v) <= CARRIED_RESULT_MAX_BYTES && give(rewritten(now, result.callId, v)));
  }

  const back: string[] = [];
  const dropped = all.filter(({ one }) => cut.dropped.includes(one.id));
  for (const [older, { at, one }] of [...dropped.entries()].reverse()) {
    const { stub, searches } = one.short;
    const given = [...(searches?.(stub) ?? []), stub].some((v) => {
      const before = new Map([...now].map(([id, those]) => [id, unsayOlder(those)]));
      before.set(at, [
        ...asSent({ made: one, content: JSON.stringify(v) }),
        ...(before.get(at) ?? []),
      ]);
      const next = answers.flatMap(({ id }) => {
        const those = before.get(id);
        return those === undefined ? [] : [[id, those] as const];
      });
      return give(
        new Map(next.map(([id, those], i) => [id, i === 0 && older > 0 ? sayOlder(those) : those])),
      );
    });
    if (!given) break;
    back.unshift(one.id);
  }

  for (const kind of ['named', 'next'] as const) {
    for (const { callId } of resultsIn(now).reverse()) {
      for (const offer of shorts.get(callId)?.offers?.[kind] ?? []) {
        const sent = resultsIn(now).find((r) => r.callId === callId);
        const stub = sent && read(sent);
        if (stub === undefined || !('cut_to_fit' in stub)) continue;
        const others = [...listOf(stub.other_offers), offer];
        give(rewritten(now, callId, { ...stub, other_offers: others }));
      }
    }
  }

  if (now === calls) return { calls, cut };
  return {
    calls: Object.assign(now as Map<number, readonly Message[]>, { withoutMore: calls }),
    cut: {
      ...cut,
      stubs: [...back, ...cut.stubs],
      dropped: cut.dropped.filter((id) => !back.includes(id)),
    },
  };
}

/**
 * These calls without what looks hold of another product (`Short.own`), also as they are without what
 * more was given. Taken out once all is cut to fit: the bytes it frees would else move other records, and
 * a search's stub that grew into a record without rows lost an offer by it (generated, P2-8d-f30).
 */
export function withoutOthers(made: readonly Made[], calls: Carried): Carried {
  const looks = new Map(made.flatMap(({ call, short: { own } }) => (own ? [[call.id, own]] : [])));
  if (looks.size === 0) return calls;
  const cleared = (all: Carried) =>
    [...looks].reduce((those, [callId, own]) => {
      const sent = resultsIn(those).find((r) => r.callId === callId);
      return sent === undefined ? those : rewritten(those, callId, own(read(sent)));
    }, all);
  const { withoutMore } = calls;
  return Object.assign(
    new Map(cleared(calls)),
    withoutMore && { withoutMore: cleared(withoutMore) },
  );
}

/**
 * These calls with the facts of listings that `list`, which is sent beside them, leaves room for. They
 * name no id and no shop, so the list is as true of these calls as of those.
 */
export function withFacts(made: readonly Made[], calls: Carried, list: string | null): Carried {
  const shorts = new Map(made.map((one) => [one.call.id, one.short]));
  const room = CARRIED_MAX_BYTES + CARRIED_MORE_BYTES - noteBytes(list);
  // As the transcript counts them, answer by answer, a byte more for each than all in one: these fill the
  // room to the last bytes, and past its bound the oldest answer would lose all its calls (replayed).
  const byAnswer = (all: Carried) => [...all.values()].reduce((n, those) => n + bytes(those), 0);
  let now = calls;
  const give = (callId: string, value: Fields): boolean => {
    const next = rewritten(now, callId, value);
    if (bytes(value) > CARRIED_RESULT_MAX_BYTES || byAnswer(next) > room) {
      return false;
    }
    now = next;
    return true;
  };

  for (const result of resultsIn(calls).reverse()) {
    const value = shorts.get(result.callId)?.stock?.(read(result));
    if (value) give(result.callId, value);
  }

  // Without them a model said of a search that it had stated no condition, which it had (live, P2-8d-f16).
  const stubs = resultsIn(calls).filter(
    (r) => 'cut_to_fit' in read(r) && shorts.get(r.callId)?.first,
  );
  const giveAll = (part: number) =>
    stubs.toReversed().every(({ callId }) => {
      const facts = shorts.get(callId)?.first?.[part];
      const sent = resultsIn(now).find((r) => r.callId === callId);
      if (facts === undefined || sent === undefined) return true;
      const stub = read(sent);
      return give(callId, { ...stub, headline: { ...(stub.headline as Fields), ...facts } });
    });
  if (giveAll(0)) giveAll(1);

  if (now === calls) return calls;
  const { withoutMore } = calls;
  return Object.assign(now as Map<number, readonly Message[]>, {
    withoutFacts: calls,
    ...(withoutMore && { withoutMore }),
  });
}
