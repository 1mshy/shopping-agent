// What an earlier answer rests on, for the turns after it (S§5.7 "Chat run"): each read tool's call
// and result again, short, built by code from the run's record. Without it a later turn holds the
// words of an answer and no sign that a tool ran for them, and the model takes true things back.
//
// The fields are listed here and no other goes along, so none a tool gains later does by itself. No
// price field and no time is among them: a price is named by its id, and code fills it. What a store
// or the person wrote is the text the first turn was shown, quoted as it was then, a figure a store
// put in a title included.
//
// What can change without the chat is not given as what is so now: of a watch's status and of a
// listing's availability only that there was one, and each record says that it is what the answer
// after it was given.
//
// Nothing is carried of a call that was refused or failed, nor of a run whose payloads are gone: they
// are trimmed 14 days after it (runs/trim.ts).
import { type Database, schema } from '@agentic-dasher/db';
import { type Message, type ToolCallPart, toolCall } from '@agentic-dasher/llm';
import { and, asc, eq, inArray } from 'drizzle-orm';
import type { StoredMessage } from './store.ts';

/** Rows of a search or of a watch list that go along, the first as code ranked them. */
export const CARRIED_ROWS = 8;
/** One result, in UTF-8 bytes; rows are left out to fit. */
export const CARRIED_RESULT_MAX_BYTES = 3 * 1024;
/** What a transcript carries of calls and results at most; the oldest go first (transcript.ts). */
export const CARRIED_MAX_BYTES = 16 * 1024;
/** What the results of one answer share, so that with their calls they stay within that. */
const ANSWER_RESULTS_MAX_BYTES = 12 * 1024;

// The notes say that what is left out was there: a model that could not see it took back what it had
// said of it (live, P2-8d). A watch list also says of each figure whether there was one, since "none
// has a target price" is said of a list of three.
const LEFT = 'left out';
const NOTE = `given to your answer below, not how things are now: for a watch or stock call list_watches or get_listing. Code left out its prices, times and stock. Name a price by its id.`;
const LIST_NOTE = `given to your answer below, not how things are now: call list_watches for that. "${LEFT}" stands for what it held then, null for none. Name a price by its id.`;
/** Whether a result held this, and never what: a price with no amount is none. */
const held = (value: unknown) =>
  value == null || (isFields(value) && value.amount_minor === null) ? null : LEFT;

type Fields = Readonly<Record<string, unknown>>;
const isFields = (value: unknown): value is Fields =>
  typeof value === 'object' && value !== null && !Array.isArray(value);
const listOf = (value: unknown): Fields[] => (Array.isArray(value) ? value.filter(isFields) : []);
const pick = (from: Fields, names: readonly string[]): Fields =>
  Object.fromEntries(names.filter((n) => Object.hasOwn(from, n)).map((n) => [n, from[n]]));

/** The same of a listing or a watch, whose state can change on a page or on screen. */
const pickThen = (from: Fields, names: readonly string[]): Fields =>
  Object.fromEntries(
    Object.entries(pick(from, names)).map(([n, value]) => [
      n,
      n === 'status' || n === 'availability' ? held(value) : value,
    ]),
  );

const ROW = [
  ...['listing_id', 'store', 'title', 'condition', 'title_condition', 'availability', 'trust'],
  ...['match', 'match_decided_by', 'section', 'set_apart_because'],
];

/** A result with its rows still to be cut to fit. */
interface Short {
  readonly rows: readonly Fields[];
  readonly note?: string;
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
    const rows = lists.flatMap((g) => listOf(g.rows)).map((r) => pickThen(r, ROW));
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
      ...{ target_price: held(w.target_price), drop_basis_points: held(w.drop_basis_points) },
      first_tracked_listing: isFields(w.first_tracked_listing)
        ? {
            ...pickThen(w.first_tracked_listing, [...ROW, 'page_gone']),
            price: held(w.first_tracked_listing.price),
          }
        : null,
    }));
    const all = rows.length + (Number(result.left_out) || 0);
    return {
      rows,
      note: LIST_NOTE,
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
        ...pick(result, ['listing_id', 'store', 'title', 'condition', 'trust', 'page_gone']),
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
    const value = { what_this_is: short.note ?? NOTE, ...short.with(short.rows.slice(0, n)) };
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

/**
 * By the id of each answer among these messages, the calls its run made and what they gave, in the
 * order they were made. One that left nothing is absent.
 */
export function carriedBy(
  db: Database,
  messages: readonly StoredMessage[],
  handles: (searchId: number) => object,
): ReadonlyMap<number, readonly Message[]> {
  const step = schema.runStep;
  const answers = messages.flatMap((m) =>
    m.author === 'assistant' && m.runId !== null ? [{ id: m.id, runId: m.runId }] : [],
  );
  const steps = db.orm
    .select({ runId: step.runId, index: step.index, name: step.toolName, payload: step.payload })
    .from(step)
    .where(
      and(
        inArray(
          step.runId,
          answers.map((a) => a.runId),
        ),
        eq(step.operationName, 'execute_tool'),
        inArray(step.toolName, Object.keys(SHORT)),
      ),
    )
    .orderBy(asc(step.index))
    .all();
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
