// What an earlier answer rests on, for the turns after it (S§5.7 "Chat run"): each read tool's call
// and result again, short, built by code from the run's record. Without it a later turn holds the
// words of an answer and no sign that a tool ran for them, and the model takes true things back.
//
// The fields are listed here and no other goes along, so none a tool gains later does by itself. No
// price field is among them, a price is named by its id, and code fills it; and no time but the one at
// which the stock of a listing looked at was read. What a store
// or the person wrote is the text the first turn was shown, quoted as it was then, a figure a store
// put in a title included.
//
// What can change without the chat (a watch's status and what it holds, a listing's stock) is never
// given as what is so now: its field is named as of then, `status_then`, and each record says that such
// a field may have changed since. It is not left out: a model that could not see it took back what it
// had truly said of it (live, P2-8d). A condition is as of then too: named bare, it was taken for what is
// so now, and "is that still so?" was answered with yes (live, P2-8d-f16). One that a read of the listing
// has stated otherwise since is named as one that was.
//
// Nothing is carried of a call that was refused or failed, nor of a run whose payloads are gone: they
// are trimmed 14 days after it (runs/trim.ts). What does not fit is cut in carried-fit.ts.
import { type Database, schema } from '@agentic-dasher/db';
import { type Message, type ToolCallPart, toolCall } from '@agentic-dasher/llm';
import type { WatchView } from '@agentic-dasher/shared';
import { and, asc, eq, inArray, sql } from 'drizzle-orm';
import { takenNumber } from '../sweep/other-product.ts';
import { itsOwn, listingById } from '../sweep/rows.ts';
import {
  CARRIED_MAX_BYTES,
  type Carried,
  type CarriedCut,
  CONDITION,
  fitCarried,
  type Made,
  type Short,
  STUB,
} from './carried-fit.ts';
import { withFacts, withMore, withoutOthers } from './carried-more.ts';
import { knownIds } from './reply.ts';
import type { StoredMessage } from './store.ts';
import { storedReads } from './stored.ts';
import { shownWatch } from './tools/common.ts';
import { noteBytes, type Untold } from './untold.ts';
import { type Fields, rulesAlone, unusual } from './unusual.ts';
import { fewer, isOdd } from './verdicts.ts';

/**
 * Whether a watch held this figure then, and never which: a price with no amount is none. Its currency
 * is said, or a model takes back that it named the right one (live, P2-8d).
 */
function held(value: unknown): string | null {
  if (value == null) return null;
  if (!isFields(value)) return 'set, left out here';
  return value.amount_minor === null ? null : `in ${value.currency}, amount left out here`;
}

const isFields = (value: unknown): value is Fields =>
  typeof value === 'object' && value !== null && !Array.isArray(value);
const listOf = (value: unknown): Fields[] => (Array.isArray(value) ? value.filter(isFields) : []);
const pick = (from: Fields, names: readonly string[]): Fields =>
  Object.fromEntries(names.filter((n) => Object.hasOwn(from, n)).map((n) => [n, from[n]]));

const without = (from: Fields, names: readonly string[]): Fields =>
  Object.fromEntries(Object.entries(from).filter(([n]) => !names.includes(n)));

/** What of a listing or a watch can change on its page or on screen. */
const CHANGES = new Set([
  'status',
  'availability',
  'page_gone',
  'restock_alert',
  'tracked_listings',
]);
/** The same of a listing or a watch, with what can change named as of then. */
const pickThen = (from: Fields, names: readonly string[]): Fields =>
  Object.fromEntries(
    Object.entries(pick(from, names)).map(([n, v]) => [CHANGES.has(n) ? `${n}_then` : n, v]),
  );

/**
 * A part of what `get_listing` gave, by the names the other tools have for the same: since P2-8d-f2 its
 * own say no more than a read of the page did. A result stored before that has these already. The time
 * of the condition (P2-8d-f5) is not among what goes along, as no other is.
 */
function plain({
  availability_when_read: stock,
  page_confirmed_gone: gone,
  condition_when_read: condition,
  ...rest
}: Fields) {
  return {
    ...rest,
    ...(condition === undefined ? {} : { condition }),
    ...(stock === undefined ? {} : { availability: stock }),
    ...(gone === undefined ? {} : { page_gone: gone }),
  } as Fields;
}

const ROW = [
  ...['listing_id', 'store', 'title', 'condition', 'title_condition', 'availability', 'trust'],
  ...['match', 'match_decided_by', 'section', 'set_apart_because'],
];

/** A search's row, without the two fields that most rows hold no value in: more rows fit. */
const rowOf = (row: Fields): Fields =>
  Object.fromEntries(
    Object.entries(pickThen(row, ROW)).filter(
      ([n, v]) => v !== null || (n !== 'title_condition' && n !== 'set_apart_because'),
    ),
  );

/** What a search made of a listing, as `get_listing` says it since P2-8d-f5. */
const VERDICT = [
  ...['by_search', 'looked_for', 'partial', 'match', 'match_decided_by', 'set_apart_because'],
  ...['group', 'section'],
];

/**
 * What the newest search made of a listing, as `get_listing` said it in `last_search` before P2-8d-f5:
 * a look is first cut to fit as that, and all that the searches made of it has a room of its own.
 */
function madeByNewest(found: Fields | null, condition: unknown, searches: readonly Fields[]) {
  const its = searches.find((s) => s.by_search === found?.search_id);
  if (found === null || its === undefined) return found;
  const { match, match_decided_by, set_apart_because: apart = null, group, section } = its;
  return {
    ...found,
    ...{ condition, match, match_decided_by, set_apart_because: apart },
    group: apart ? 'set_apart' : (group ?? (match === 'exact' ? 'exact' : 'substitute')),
    section: apart ? null : (section ?? 'ranked'),
  } as Fields;
}

/**
 * Further offers of a search for its stub: each listing that a reply named, with its match, and the
 * next that ranks, exact, at another shop than the first offer's and not at one to be careful with; none
 * where the search has no first offer, since what no offer qualified for is not said of the next.
 * With its first offer alone in view a model that was asked for another shop said there was none, or
 * named the one it had been told to leave out (live, P2-8d-f2).
 */
function furtherOffers(rows: readonly Fields[], top: Fields | null, named: ReadonlySet<unknown>) {
  const others = rows.filter((r) => r.listing_id !== top?.listing_id);
  const next = others.find(
    (r) =>
      top?.listing_id != null &&
      !named.has(r.listing_id) &&
      r.match === 'exact' &&
      r.section === 'ranked' &&
      r.trust !== 'caution' &&
      r.store !== top?.store,
  );
  const of = (r: Fields) => ({ ...pick(r, ['listing_id', 'store']), ...unusual(r) });
  return {
    named: others
      .filter((r) => named.has(r.listing_id))
      .map((r) => ({ ...of(r), ...pick(r, ['match']) })),
    next: next === undefined ? [] : [of(next)],
  };
}

/** What the stub of a search says of its first offer where there is room (carried-more.ts). */
function firstOffer(top: Fields | null, rows: readonly Fields[]): readonly Fields[] {
  if (top?.listing_id == null) return [];
  const its = pick(top, ['listing_id']);
  const { match } = rows.find((r) => r.listing_id === top.listing_id) ?? {};
  return [
    { ...its, ...pickThen(top, ['condition', 'availability']) },
    { ...its, ...(match === undefined ? {} : { match }) },
  ].filter((facts) => Object.keys(facts).length > 1);
}

/** The newest read of a listing's stock among what a search and the watches read of it. */
function newestStock(reads: readonly Fields[]): Fields | null {
  const dated = reads.map(plain).filter((r) => typeof r.availability_read_at === 'string');
  const [first, ...rest] = dated.map((r) => pick(r, ['availability', 'availability_read_at']));
  const at = (r: Fields) => String(r.availability_read_at);
  return first === undefined ? null : rest.reduce((a, b) => (at(b) > at(a) ? b : a), first);
}

/**
 * What goes along of each read tool's result. `handles`: the placeholders of a search as of now;
 * `named`: the listings that the replies in view name.
 */
export const SHORT: Readonly<
  Record<
    string,
    (result: Fields, handles: (searchId: number) => object, named?: ReadonlySet<unknown>) => Short
  >
> = {
  search_products(result, handles, byReplies = new Set()) {
    const { headline, search_id: id } = result;
    const groups = ['exact', 'substitute', 'used', 'set_apart'].map((g) => result[g]);
    const lists = groups.filter(isFields);
    const rows = lists.flatMap((g) => listOf(g.rows)).map(rowOf);
    const out = lists.reduce((n, g) => n + (Number(g.left_out) || 0), rows.length);
    const named: Fields = typeof id === 'number' ? { ...handles(id) } : {};
    // In a stub the placeholder alone: the sentence around it stands in every full record.
    const asked = String(named.asked_for ?? '');
    const names = ['listing_id', 'none_because'];
    const top = isFields(headline) ? headline : null;
    const byRules = rulesAlone(top, rows);
    // Where no row of the first offer goes along, its shop stands beside its id.
    const alone = top && {
      ...pick(top, ['store']),
      ...unusual(
        top,
        rows.find((r) => r.listing_id === top.listing_id),
      ),
    };
    return {
      rows,
      with(kept) {
        const inRow = top !== null && kept.some((r) => r.listing_id === top.listing_id);
        return {
          ...pick(result, ['search_id', 'status', 'partial', 'no_result', 'coverage']),
          ...byRules,
          ...(top && {
            headline: { ...pick(top, [...names, 'qualified_stores']), ...(inRow ? {} : alone) },
          }),
          ...(lists.length === 0 ? {} : { listings: kept, left_out: out - kept.length }),
          ...named,
        };
      },
      stub: {
        ...STUB,
        ...pick(result, ['search_id', 'no_result']),
        ...(result.partial === true ? { partial: true } : {}),
        ...byRules,
        ...(top && { headline: { ...pick(top, names), ...alone } }),
        ...(asked === '' ? {} : { asked_for: /^\{asked:\d+\}/.exec(asked)?.[0] ?? asked }),
      },
      offers: furtherOffers(rows, top, byReplies),
      first: firstOffer(top, rows),
    };
  },
  list_watches(result) {
    const rows = listOf(result.watches).map((w) => ({
      ...pickThen(w, ['watch_id', 'status', 'name', 'restock_alert', 'tracked_listings']),
      target_price_then: held(w.target_price),
      drop_basis_points_then: held(w.drop_basis_points),
      first_tracked_listing: isFields(w.first_tracked_listing)
        ? {
            ...pickThen(w.first_tracked_listing, [...ROW, 'page_gone']),
            price_then: held(w.first_tracked_listing.price),
          }
        : null,
    }));
    const all = rows.length + (Number(result.left_out) || 0);
    return {
      rows,
      with: (kept) => ({ watches: kept, left_out: all - kept.length }),
      // Of an empty list nothing is cut.
      stub: all === 0 ? { watches_then: 'none' } : STUB,
    };
  },
  get_listing(given) {
    const result = plain(given);
    const rows = listOf(result.watches).map((w) =>
      pickThen(plain(w), ['watch_id', 'role', 'availability']),
    );
    const all = rows.length + (Number(result.watches_left_out) || 0);
    // A result from before P2-8d-f5 has none, and what its newest search made of it in `last_search`.
    const searches = listOf(result.searches);
    const read = isFields(result.last_search) ? plain(result.last_search) : null;
    const found = madeByNewest(read, result.condition, searches);
    const { condition, ...other } = unusual(found ?? {});
    const made = {
      ...(condition === undefined || condition === result.condition ? {} : { condition }),
      ...other,
    };
    const out = Number(result.searches_left_out) || 0;
    const odd = searches.some(isOdd);
    return {
      rows,
      with: (kept) => ({
        ...pickThen(result, ['listing_id', 'store', 'title', 'condition', 'trust', 'page_gone']),
        // The listing is named above; what is kept is what that search made of it.
        last_search: found
          ? pickThen(found, [
              'search_id',
              'group',
              'condition',
              ...ROW.slice(ROW.indexOf('title_condition')),
            ])
          : null,
        watches: kept,
        watches_left_out: all - kept.length,
      }),
      stub: {
        ...STUB,
        ...pick(result, ['listing_id', 'store']),
        ...unusual(pick(result, ['condition', 'page_gone'])),
        // Which search made that of it: its newest one may have looked for another product.
        ...(Object.keys(made).length === 0
          ? {}
          : { last_search: { ...pick(found ?? {}, ['search_id']), ...made } }),
      },
      // In place of what the newest made of it, which alone would speak for all of them. What it read
      // of the page stays, as what a title states does in a stub.
      searches({ last_search: its, ...sent }) {
        const stub = 'cut_to_fit' in sent;
        // In a stub only where one is out of the ordinary, and not who decided it.
        if (searches.length === 0 || (stub && !odd)) return [];
        const names = stub ? VERDICT.filter((n) => n !== 'match_decided_by') : VERDICT;
        return fewer(searches).map((some) => {
          const less = out + searches.length - some.length;
          return {
            ...sent,
            ...(stub
              ? isFields(its) && {
                  last_search: without(its, ['match', 'set_apart_because']),
                }
              : {
                  last_search:
                    read &&
                    pickThen(read, ['search_id', 'title_condition', 'availability', 'trust']),
                }),
            searches: some.map((s) => pick(s, names)),
            ...(less > 0 ? { searches_left_out: less } : {}),
          };
        });
      },
      // Under the id of the search that read it, a model took it for a read of what that search had looked
      // for (live, P2-8d-f16). A result from before P2-8d-f5 goes along as it always did.
      stock(sent) {
        const stock = Array.isArray(result.searches)
          ? newestStock([read ?? {}, ...listOf(result.watches)])
          : null;
        if (stock === null || 'cut_to_fit' in sent) return null;
        const { availability, availability_read_at } = stock;
        const is = { availability_then: availability, availability_read_at };
        const unlessSame = (its: unknown) =>
          isFields(its) && its.availability_then === availability
            ? without(its, ['availability_then'])
            : its;
        return Object.fromEntries(
          Object.entries(sent).flatMap(([name, v]) => [
            [name, name === 'last_search' ? unlessSame(v) : v],
            // Beside what else can change of the page.
            ...(name === 'page_gone_then' ? Object.entries(is) : []),
          ]),
        );
      },
    };
  },
};

function parsed(text: unknown): Fields | null {
  if (typeof text !== 'string') return null;
  try {
    const value: unknown = JSON.parse(text);
    return isFields(value) ? value : null;
  } catch {
    return null;
  }
}

/**
 * The call as the run read it: a call without arguments has no text at all from some models, which
 * the seam reads as `{}`. What did not parse then is no call now.
 */
function again(id: string, name: string, raw: unknown): ToolCallPart | null {
  const call = typeof raw === 'string' ? toolCall(id, name, raw) : null;
  return call?.argumentsParsed ? { ...call, rawArguments: JSON.stringify(call.arguments) } : null;
}

const answersOf = (messages: readonly StoredMessage[]) =>
  messages.flatMap((m) =>
    m.author === 'assistant' && m.runId !== null ? [{ id: m.id, runId: m.runId }] : [],
  );

/** The listings that stand in this value. */
function listingsIn(value: unknown): number[] {
  if (Array.isArray(value)) return value.flatMap(listingsIn);
  if (!isFields(value)) return [];
  const id = value.listing_id;
  return [...(typeof id === 'number' ? [id] : []), ...Object.values(value).flatMap(listingsIn)];
}

/**
 * This value with each condition named as of then, and one that is no longer the one a read of its
 * listing stated last (`last`) as one that was: beside a look or a list that gives the newer one, the
 * older read as said of now, and "it is new, yes, still" as well (live, P2-8d-f16). One that is not
 * there (null) states nothing.
 */
function conditionsThen<T>(value: T, last: ReadonlyMap<unknown, unknown>, of?: unknown): T {
  if (Array.isArray(value)) return value.map((v) => conditionsThen(v, last, of)) as T;
  if (!isFields(value)) return value;
  const id = value.listing_id ?? of;
  return Object.fromEntries(
    Object.entries(value).map(([name, v]) =>
      name === 'condition' && v !== null
        ? [last.has(id) && last.get(id) !== v ? CONDITION.was : CONDITION.asOfThen, v]
        : [name, conditionsThen(v, last, id)],
    ),
  ) as T;
}

/**
 * In a stub a condition that no page stated is said to be that: `unknown` beside "less than this tool gave
 * you" could be read as one that was not kept, and silence as new.
 */
const notStated = ({ condition, ...facts }: Fields): Fields => {
  const its = condition === null ? { ...facts, [CONDITION.asOfThen]: condition } : facts;
  const said = (name: string, v: unknown) =>
    Object.values<string>(CONDITION).includes(name) && (v === null || v === 'unknown')
      ? 'not stated'
      : v;
  return Object.fromEntries(Object.entries(its).map(([name, v]) => [name, said(name, v)]));
};

/** The same of all that can go along of a result, without a next offer whose page is `gone` by now. */
export function asOfNow(
  short: Short,
  last: ReadonlyMap<unknown, unknown>,
  gone: ReadonlySet<unknown>,
): Short {
  const of = <T>(value: T) => conditionsThen(value, last);
  const { rows, with: build, stub, searches, offers, stock, first } = short;
  return {
    rows,
    with: (kept) => of(build(kept)),
    stub: of(stub),
    ...(searches && { searches: (sent) => of(searches(sent)) }),
    ...(offers && {
      offers: of({ ...offers, next: offers.next.filter((o) => !gone.has(o.listing_id)) }),
    }),
    // The record it is given has its names already.
    ...(stock && { stock }),
    ...(first && { first: of(first).map(notStated) }),
  };
}

/**
 * What can go along of a look, without what a read of another product gave once the person's word for
 * that product has ended (S§5.8): by the rule that leaves the read's condition out (`itsOwn`), or the
 * stock of the one stands beside the condition of the other. Nothing takes its place: the stock that goes
 * along is of the newest read that is left, and there is none where none is.
 *
 * While a word is in force nothing is left out, though `itsOwn` leaves the time of an earlier one out of
 * the condition then too: the listing is the other product again, whose stock was read in that time, and
 * the first product's older stock took its place (PR 199's review).
 */
function onlyItsOwn(db: Database, look: Fields, short: Short): Short {
  const { listing_id: id, last_search: found, watches } = look;
  const listing = typeof id === 'number' ? listingById(db, id) : undefined;
  if (listing === undefined || takenNumber(listing) !== null) return short;
  const own = itsOwn(db, listing.id);
  if (own === undefined) return short;
  const o = schema.priceObservation;
  const isOthers = ({ availability_read_at: at }: Fields): boolean => {
    if (typeof at !== 'string') return false;
    const those = and(eq(o.listingId, listing.id), eq(o.observedAt, at), sql`not (${own})`);
    return db.orm.select({ id: o.id }).from(o).where(those).limit(1).get() !== undefined;
  };
  const searched = isFields(found) && isOthers(found);
  const watched = new Set(listOf(watches).flatMap((w) => (isOthers(w) ? [w.watch_id] : [])));
  if (!searched && watched.size === 0) return short;
  const left = {
    ...look,
    last_search: searched ? null : found,
    watches: listOf(watches).filter((w) => !watched.has(w.watch_id)),
  };
  const stock = SHORT.get_listing?.(left, () => ({})).stock;
  return {
    ...short,
    ...(stock && { stock }),
    own: (sent) => ({
      ...sent,
      ...(searched && isFields(sent.last_search)
        ? { last_search: without(sent.last_search, ['title_condition', 'availability_then']) }
        : {}),
      ...(Array.isArray(sent.watches)
        ? {
            watches: listOf(sent.watches).map((w) =>
              watched.has(w.watch_id) ? without(w, ['availability_then']) : w,
            ),
          }
        : {}),
    }),
  };
}

/** The results among these messages. */
export const resultsOf = (messages: readonly Message[]) =>
  messages.flatMap((m) => (m.role === 'tool_result' ? [m] : []));

/** The calls of read tools that the runs of these answers made. */
function stepsOf(
  db: Database,
  answers: readonly { readonly runId: number }[],
  tools: readonly string[] = Object.keys(SHORT),
) {
  const step = schema.runStep;
  return db.orm
    .select({ runId: step.runId, index: step.index, name: step.toolName, payload: step.payload })
    .from(step)
    .where(
      and(
        inArray(
          step.runId,
          answers.map((a) => a.runId),
        ),
        eq(step.operationName, 'execute_tool'),
        inArray(step.toolName, tools),
      ),
    )
    .orderBy(asc(step.index))
    .all();
}

const WATCHES_CHANGED =
  'Note from code: a watch has changed since list_watches was last called here. What was said of the watches before may no longer hold.';
const SETTINGS = ['watch_id', 'status', 'target_price', 'drop_basis_points', 'restock_alert'];
/**
 * What stands beside the person's new message when a watch is no longer as the newest watch list of
 * the conversation said, or one is new or gone; else null. All its messages are asked, not only those
 * that are sent: a later answer can repeat what a list said that is no longer among them. Told only in
 * the record of that list, a model went by its own last words and called a paused watch paused after
 * it was not (live, P2-8d).
 */
export function watchesNote(
  db: Database,
  messages: readonly StoredMessage[],
  watches: () => readonly WatchView[],
): string | null {
  const answers = answersOf(messages);
  const steps = stepsOf(db, answers, ['list_watches']);
  const lists = answers.flatMap(({ runId }) =>
    steps.flatMap(({ runId: of, payload }) => {
      if (of !== runId || !isFields(payload)) return [];
      const list = payload.isError === false ? parsed(payload.content) : null;
      return list === null ? [] : [list];
    }),
  );
  const told = lists.at(-1);
  if (told === undefined) return null;
  const then = listOf(told.watches).map((w) => JSON.stringify(pick(w, SETTINGS)));
  const current = watches();
  const now = new Set(current.map((w) => JSON.stringify(pick(shownWatch(w), SETTINGS))));
  const same =
    then.every((w) => now.has(w)) && current.length === then.length + (Number(told.left_out) || 0);
  return same ? null : WATCHES_CHANGED;
}

/**
 * What goes along before each answer among these messages, by its id: the calls its run made and what
 * they gave, in the order they were made, cut to fit in 16 KiB with what `untold` then says beside the
 * new message, and then given what fits in a room of its own (carried-more.ts), the list in all its words
 * counted before the last of it. An answer whose run
 * left nothing is absent.
 */
export function carriedBy(
  db: Database,
  messages: readonly StoredMessage[],
  handles: (searchId: number) => object,
  untold: Untold,
): { readonly calls: Carried; readonly cut: CarriedCut } {
  const answers = answersOf(messages);
  const steps = stepsOf(db, answers);
  const texts = messages.flatMap((m) => (m.author === 'assistant' ? [m.text] : []));
  const named = knownIds([], texts, { asked: () => false, counted: () => false }).listing;
  const given = steps.flatMap(({ name, payload, index, runId }) => {
    if (name === null || !isFields(payload) || payload.isError !== false) return [];
    const result = parsed(payload.content);
    return result ? [{ runId, name, index, arguments: payload.arguments, result }] : [];
  });
  const stored = storedReads(db);
  const ids = [...new Set(given.flatMap((g) => listingsIn(g.result)))];
  const last = new Map([...stored.lastStated(ids)].map(([id, s]) => [id, s.condition]));
  const gone = new Set([...stored.listings(ids)].flatMap(([id, l]) => (l.gone ? [id] : [])));
  const made = answers.map(({ runId }) =>
    given.flatMap(({ name, index, result, ...step }): Made[] => {
      if (step.runId !== runId) return [];
      const id = `${runId}_${index}`;
      const call = again(`kept_${id}`, name, step.arguments);
      const short = SHORT[name]?.(result, handles, named);
      if (!call || !short) return [];
      const now = asOfNow(short, last, gone);
      return [{ id, call, short: name === 'get_listing' ? onlyItsOwn(db, result, now) : now }];
    }),
  );
  // The less goes along, the more is untold: a list that is bounded, so there is an end to it.
  for (let room = CARRIED_MAX_BYTES; ; ) {
    const { sent, cut } = fitCarried(made, room);
    const all = sent.flat();
    const calls = new Map(
      answers.flatMap(({ id }, i) => (sent[i]?.length ? [[id, sent[i]] as const] : [])),
    );
    const list = noteBytes(untold(messages, calls));
    const over = Buffer.byteLength(JSON.stringify(all), 'utf8') + list - CARRIED_MAX_BYTES;
    if (over > 0 && list > 0) {
      room -= Math.max(over, 128);
      continue;
    }
    const byAnswer = answers.map(({ id }, i) => ({ id, made: made[i] ?? [] }));
    const more = withMore(byAnswer, calls, cut, (its) => untold(messages, its));
    const its = made.flat();
    // The list is made from the calls as they then stand, as the request makes it again (first-call.ts):
    // made before the other products' words went, it grew there by their bytes, past the 20 KiB (P2-W4a).
    const own = withoutOthers(its, more.calls);
    return { ...more, calls: withFacts(its, own, untold.withSearches(messages, own)) };
  }
}
