// What an earlier answer rests on, for the turns after it (S§5.7 "Chat run"): each read tool's call
// and result again, short, built by code from the run's record. Without it a later turn holds the
// words of an answer and no sign that a tool ran for them, and the model takes true things back.
//
// The fields are listed here and no other goes along, so none a tool gains later does by itself. No
// price field and no time is among them: a price is named by its id, and code fills it. What a store
// or the person wrote is the text the first turn was shown, quoted as it was then, a figure a store
// put in a title included.
//
// What can change without the chat (a watch's status and what it holds, a listing's stock) is never
// given as what is so now: its field is named as of then, `status_then`, and each record says that such
// a field may have changed since. It is not left out: a model that could not see it took back what it
// had truly said of it (live, P2-8d).
//
// Nothing is carried of a call that was refused or failed, nor of a run whose payloads are gone: they
// are trimmed 14 days after it (runs/trim.ts).
import { type Database, schema } from '@agentic-dasher/db';
import { type Message, type ToolCallPart, toolCall } from '@agentic-dasher/llm';
import type { WatchView } from '@agentic-dasher/shared';
import { and, asc, eq, inArray } from 'drizzle-orm';
import type { StoredMessage } from './store.ts';
import { shownWatch } from './tools/common.ts';

/** Rows of a search or of a watch list that go along, the first as code ranked them. */
export const CARRIED_ROWS = 8;
/** One result, in UTF-8 bytes; rows are left out to fit. */
export const CARRIED_RESULT_MAX_BYTES = 3 * 1024;
/** What a transcript carries of calls and results at most; the oldest go first (transcript.ts). */
export const CARRIED_MAX_BYTES = 16 * 1024;
/** What the results of one answer share, so that with their calls they stay within that. */
const ANSWER_RESULTS_MAX_BYTES = 12 * 1024;

// It says what the record is and judges no answer: code checked the figures of one, not its words.
const NOTE =
  'what a tool gave you before the reply below. It had prices and times, left out here: name a price by its id. A _then field may have changed: for now, call list_watches or get_listing.';
/**
 * Whether a watch held this figure then, and never which: a price with no amount is none. Its currency
 * is said, or a model takes back that it named the right one (live, P2-8d).
 */
function held(value: unknown): string | null {
  if (value == null) return null;
  if (!isFields(value)) return 'set, left out here';
  return value.amount_minor === null ? null : `in ${value.currency}, amount left out here`;
}

type Fields = Readonly<Record<string, unknown>>;
const isFields = (value: unknown): value is Fields =>
  typeof value === 'object' && value !== null && !Array.isArray(value);
const listOf = (value: unknown): Fields[] => (Array.isArray(value) ? value.filter(isFields) : []);
const pick = (from: Fields, names: readonly string[]): Fields =>
  Object.fromEntries(names.filter((n) => Object.hasOwn(from, n)).map((n) => [n, from[n]]));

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

/** Said in a record whose list, if it has a row, is not all that was found or watched. */
const CUT = 'there are more: do not call these all';

/** A result with its rows still to be cut to fit. */
interface Short {
  readonly rows: readonly Fields[];
  readonly with: (rows: readonly Fields[]) => Fields;
}

/** What goes along of each read tool's result; `handles`: the placeholders of a search as of now. */
const SHORT: Readonly<
  Record<string, (result: Fields, handles: (searchId: number) => object) => Short>
> = {
  search_products(result, handles) {
    const { headline, search_id: id } = result;
    const groups = ['exact', 'substitute', 'used', 'set_apart'].map((g) => result[g]);
    const lists = groups.filter(isFields);
    const rows = lists.flatMap((g) => listOf(g.rows)).map(rowOf);
    const out = lists.reduce((n, g) => n + (Number(g.left_out) || 0), rows.length);
    return {
      rows,
      with: (kept) => ({
        ...pick(result, ['search_id', 'status', 'partial', 'no_result', 'coverage']),
        ...pick(result, ['identity_checked_by_rules_only']),
        ...(isFields(headline)
          ? { headline: pick(headline, ['listing_id', 'none_because', 'qualified_stores']) }
          : {}),
        ...(lists.length === 0 ? {} : { listings: kept, left_out: out - kept.length }),
        ...(typeof id === 'number' ? handles(id) : {}),
      }),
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
    };
  },
  get_listing(result) {
    const rows = listOf(result.watches).map((w) =>
      pickThen(w, ['watch_id', 'role', 'availability']),
    );
    const all = rows.length + (Number(result.watches_left_out) || 0);
    const { last_search: found } = result;
    return {
      rows,
      with: (kept) => ({
        ...pickThen(result, ['listing_id', 'store', 'title', 'condition', 'trust', 'page_gone']),
        // The listing is named above; what is kept is what that search made of it.
        last_search: isFields(found)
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
    };
  },
};

/**
 * The result as JSON of at most `max` bytes: rows taken off its end, then the title of a listing that
 * is still too long, whose id names it. Its other fields are short and always stand.
 */
function fitted(short: Short, max: number): string {
  for (let n = Math.min(short.rows.length, CARRIED_ROWS); ; n--) {
    const fields = short.with(short.rows.slice(0, n));
    const left = Number(fields.left_out ?? fields.watches_left_out) || 0;
    const value = {
      what_this_is: NOTE,
      ...(left > 0 && n > 0 ? { list_is_cut: CUT } : {}),
      ...fields,
    };
    const text = JSON.stringify(value);
    if (Buffer.byteLength(text, 'utf8') <= max) return text;
    if (n === 0) return JSON.stringify({ ...value, title: undefined });
  }
}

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
 * By the id of each answer among these messages, the calls its run made and what they gave, in the
 * order they were made. One that left nothing is absent.
 */
export function carriedBy(
  db: Database,
  messages: readonly StoredMessage[],
  handles: (searchId: number) => object,
): ReadonlyMap<number, readonly Message[]> {
  const answers = answersOf(messages);
  const steps = stepsOf(db, answers);
  const carried = new Map<number, readonly Message[]>();
  for (const { id, runId } of answers) {
    const made = steps.flatMap(({ name, payload, index, runId: of }) => {
      if (of !== runId || name === null || !isFields(payload) || payload.isError !== false)
        return [];
      const call = again(`kept_${runId}_${index}`, name, payload.arguments);
      const result = parsed(payload.content);
      const short = result && SHORT[name]?.(result, handles);
      return call && short ? [{ call, short }] : [];
    });
    if (made.length === 0) continue;
    const max = Math.min(CARRIED_RESULT_MAX_BYTES, ANSWER_RESULTS_MAX_BYTES / made.length);
    carried.set(
      id,
      made.flatMap(({ call, short }): Message[] => [
        { role: 'assistant', content: [call] },
        {
          role: 'tool_result',
          callId: call.id,
          name: call.name,
          content: fitted(short, max),
          isError: false,
        },
      ]),
    );
  }
  return carried;
}
