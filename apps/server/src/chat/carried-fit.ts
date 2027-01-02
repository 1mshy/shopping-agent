// How the records of earlier calls (carried.ts) are cut to what may go along (S§5.7 "Chat run").
//
// While all of them fit, each goes along with its first rows. When they do not, every call first gets
// a stub: one line with the ids it was about, the shop, and what of the offer must not be missed. What
// is left of the room goes to the records themselves, the newest answer's first, and the older stubs
// leave room for that answer's first rows: the next message is most often about it. A search's first
// offer always has its shop beside it: a model that was given `{headline:1}` alone named the very shop
// it said it had left out (live, P2-8d). A stub holds no price, no time and no count.
//
// Pure. Every size is of the bytes as they are sent: a result is text in a message, so its quotes are
// escaped there, and its call goes with it.
import type { Message, ToolCallPart } from '@agentic-dasher/llm';
import type { Fields } from './unusual.ts';

/** Rows of a search or of a watch list that go along, the first as code ranked them. */
export const CARRIED_ROWS = 8;
/** One result, in UTF-8 bytes; rows are left out to fit. */
export const CARRIED_RESULT_MAX_BYTES = 3 * 1024;
/** What a transcript carries of calls and results at most, less what has a room of its own. */
export const CARRIED_MAX_BYTES = 16 * 1024;
/** That room, spent once all the rest is fixed, so that it takes nothing from it (carried-more.ts). */
export const CARRIED_MORE_BYTES = 4 * 1024;
/**
 * Of that, what the stubs of the answers before the newest take: at most the first, and never what the
 * newest answer's records need with their first rows, but for the second, which is always theirs.
 */
const OLDER_STUBS_MAX_BYTES = 12 * 1024;
const OLDER_STUBS_MIN_BYTES = 4 * 1024;
const FIRST_ROWS = 3;
/** By how much a result with no row left is made smaller until an answer's records fit. */
const STEP_BYTES = 128;

/** By the id of an answer, the calls and results that stand before it. */
export type Carried = ReadonlyMap<number, readonly Message[]> & {
  /** The same without what was given of the room of its own: a run whose money is short sends that. */
  readonly withoutMore?: Carried;
  /** The same without the facts given last of all (`withFacts`): the first to go where money is short. */
  readonly withoutFacts?: Carried;
};

/** A result with its rows still to be cut to fit, and the line that stands for it where it does not. */
export interface Short {
  readonly rows: readonly Fields[];
  readonly with: (rows: readonly Fields[]) => Fields;
  readonly stub: Fields;
  /** This record or stub of a look, with what every search made of the listing: the fullest first. */
  readonly searches?: (sent: Fields) => readonly Fields[];
  /** Further offers of a search for its stub: those that replies named, and the next in code's order. */
  readonly offers?: { readonly named: readonly Fields[]; readonly next: readonly Fields[] };
  /** This record of a look with the stock of the listing at its own level; null where that is not known. */
  readonly stock?: (sent: Fields) => Fields | null;
  /** This record or stub of a look without what reads of another product gave; absent where none did. */
  readonly own?: (sent: Fields) => Fields;
  /** What the stub of a search says of its first offer where there is room: condition and stock, its match. */
  readonly first?: readonly Fields[];
}
/** One call of an earlier answer. */
export interface Made {
  /** Its run and its step there, for the log. */
  readonly id: string;
  readonly call: ToolCallPart;
  readonly short: Short;
}
interface Sent {
  readonly made: Made;
  readonly content: string;
  /** Rows in it, and one more for a title of its own that was not cut; null in a stub. */
  readonly holds: number | null;
}

/**
 * A condition as of then, and one that a read has stated otherwise since. No longer than `condition`, so
 * that nothing is cut for the name: five bytes more on each cost rows and records that were sent before
 * (PR 154's review).
 */
export const CONDITION = { asOfThen: 'cond_then', was: 'cond_was' } as const;

// It says what the record is and judges no answer: code checked the figures of one, not its words.
const NOTE = {
  what_this_is:
    'what a tool gave you before the reply below. Prices are left out: name one by id. A headline or _then field may have changed, _was has: call list_watches; only a search reads a page.',
};
/** Said in a record whose list is not all that was found or watched, and in one with none of it. */
const CUT = 'there are more: do not call these all';
const NONE_LEFT = 'no row of its list is here';
/** What a stub begins with. */
export const STUB = { cut_to_fit: 'less than this tool gave you' };
/** Said in the first record that goes along, when the calls before it did not fit even as stubs. */
const OLDER = { older_calls: 'none of the calls made before this one is here' };

const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value), 'utf8');
export const asSent = ({ made: { call }, content }: Pick<Sent, 'made' | 'content'>): Message[] => [
  { role: 'assistant', content: [call] },
  { role: 'tool_result', callId: call.id, name: call.name, content, isError: false },
];
const sizeOf = (sent: readonly Sent[]) => sent.reduce((n, one) => n + bytes(asSent(one)), 0);

/**
 * What these calls take of the 20 KiB, as the transcript counts them: each answer's by themselves, a byte
 * more for each answer after the first than all in one, by which they passed the bound (P2-W4a).
 */
export const carriedBytes = (calls: Carried): number =>
  [...calls.values()].reduce((n, those) => n + bytes(those), 0);

const stubOf = (made: Made): Sent => ({
  made,
  content: JSON.stringify(made.short.stub),
  holds: null,
});

/**
 * The result as JSON of at most `max` bytes, with at most `most` rows: rows taken off its end, then
 * the title of a listing that is still too long, whose id names it. Its other fields are short and
 * always stand.
 */
function record(made: Made, note: Fields, most: number, max = CARRIED_RESULT_MAX_BYTES): Sent {
  const { rows, with: build } = made.short;
  for (let n = Math.min(rows.length, most); ; n--) {
    const fields = build(rows.slice(0, n));
    const left = Number(fields.left_out ?? fields.watches_left_out) || 0;
    const value = {
      ...note,
      ...(left > 0 ? { list_is_cut: n > 0 ? CUT : NONE_LEFT } : {}),
      ...fields,
    };
    const content = JSON.stringify(value);
    if (Buffer.byteLength(content, 'utf8') <= max) return { made, content, holds: n + 1 };
    if (n === 0) return { made, content: JSON.stringify({ ...value, title: undefined }), holds: 0 };
  }
}

/** The records of one answer's calls, all cut alike. What they are is said once, in the first. */
const alike = (calls: readonly Made[], most: number, max?: number) =>
  calls.map((made, i) => record(made, i === 0 ? NOTE : {}, most, max));

/**
 * The same with as many rows each as `room` holds, and one row more for the last calls while it does;
 * else with no row and without the longest titles; or null.
 */
function within(calls: readonly Made[], room: number): Sent[] | null {
  for (let most = CARRIED_ROWS; most >= 0; most--) {
    let sent = alike(calls, most);
    if (sizeOf(sent) > room) continue;
    const one = alike(calls, most + 1);
    for (let i = calls.length - 1; i >= 0 && most < CARRIED_ROWS; i--) {
      const more = sent.with(i, one[i] as Sent);
      if (sizeOf(more) <= room) sent = more;
    }
    return sent;
  }
  for (let max = CARRIED_RESULT_MAX_BYTES - STEP_BYTES; max > 0; max -= STEP_BYTES) {
    const sent = alike(calls, 0, max);
    if (sizeOf(sent) <= room) return sent;
  }
  return null;
}

/** An answer's records in `room`: of all its calls, or of its last ones and stubs of those before. */
function grown(stubs: readonly Sent[], room: number): readonly Sent[] {
  const all = within(
    stubs.map((s) => s.made),
    room,
  );
  if (all !== null) return all;
  const sent = [...stubs];
  for (const [i, stub] of [...stubs.entries()].reverse()) {
    const left = room - sizeOf(sent) + sizeOf([stub]);
    sent.splice(i, 1, ...(within([stub.made], left) ?? [stub]));
  }
  return sent;
}

/** Whether an answer was given less than a row of what it found, or a stub for one of its calls. */
const wants = (sent: readonly Sent[]) =>
  sent.some((s) => s.holds === null) ||
  (sent.some((s) => s.made.short.rows.length > 0) && !sent.some((s) => (s.holds ?? 0) > 1));

/** The stubs that fit: the newest answer's in all the room, those before it in their share. */
function stubsOf(answers: readonly (readonly Made[])[], room: number): Sent[][] {
  const newest = answers.findLast((calls) => calls.length > 0) ?? [];
  const spare = room - sizeOf(alike(newest, FIRST_ROWS));
  let all = room;
  let older = Math.max(OLDER_STUBS_MIN_BYTES, Math.min(OLDER_STUBS_MAX_BYTES, spare));
  let full = false;
  return answers
    .toReversed()
    .map((calls) =>
      calls
        .toReversed()
        .flatMap((made) => {
          const stub = stubOf(made);
          const size = sizeOf([stub]);
          // Once one does not fit, none before it goes: what is missing is then the oldest.
          full ||= size > (calls === newest ? all : Math.min(all, older));
          if (full) return [];
          all -= size;
          if (calls !== newest) older -= size;
          return [stub];
        })
        .reverse(),
    )
    .reverse();
}

/** The ids of the calls that go along with less than their own record would hold, or not at all. */
export type CarriedCut = Readonly<Record<'shortened' | 'stubs' | 'dropped', readonly string[]>>;

/** These messages, no record of which says that. */
export const unsayOlder = (messages: readonly Message[]): readonly Message[] =>
  messages.map((m) => {
    if (m.role !== 'tool_result' || !m.content.startsWith('{"older_calls"')) return m;
    const { older_calls: _, ...said } = JSON.parse(m.content);
    return { ...m, content: JSON.stringify(said) };
  });

/** These messages, the first record of which says that no call made before it is here. */
export function sayOlder(messages: readonly Message[]): readonly Message[] {
  const first = messages.find((m) => m.role === 'tool_result');
  return messages.map((m) =>
    m === first && m.role === 'tool_result'
      ? { ...m, content: JSON.stringify({ ...OLDER, ...JSON.parse(m.content) }) }
      : m,
  );
}

/** What goes along of each answer's calls in `limit` bytes, the oldest answer first. */
export function fitCarried(
  answers: readonly (readonly Made[])[],
  limit = CARRIED_MAX_BYTES,
): {
  readonly sent: readonly (readonly Message[])[];
  readonly cut: CarriedCut;
} {
  const whole = answers.map((calls) => calls.map((made) => record(made, NOTE, CARRIED_ROWS)));
  const messages = (all: readonly (readonly Sent[])[]) => all.map((sent) => sent.flatMap(asSent));
  if (sizeOf(whole.flat()) <= limit) {
    return { sent: messages(whole), cut: { shortened: [], stubs: [], dropped: [] } };
  }
  const room = limit - bytes(JSON.stringify(OLDER));
  const sent: (readonly Sent[])[] = stubsOf(answers, room);
  for (let i = sent.length - 1; i >= 0; i--) {
    const stubs = sent[i] ?? [];
    if (stubs.length === 0) continue;
    const more = grown(stubs, room - sizeOf(sent.flat()) + sizeOf(stubs));
    sent[i] = more;
    // What is left would give an older answer what this one did not get.
    if (wants(more)) break;
  }
  const kept = new Map(sent.flat().map((s) => [s.made.id, s]));
  const ids = (which: (as: Sent | undefined, own: Sent) => boolean) =>
    whole.flat().flatMap((own) => (which(kept.get(own.made.id), own) ? [own.made.id] : []));
  const cut: CarriedCut = {
    shortened: ids((as, own) => as != null && as.holds !== null && as.holds < (own.holds ?? 0)),
    stubs: ids((as) => as?.holds === null),
    dropped: ids((as) => as === undefined),
  };
  if (cut.dropped.length === 0) return { sent: messages(sent), cut };
  const at = sent.findIndex((s) => s.length > 0);
  return { sent: messages(sent).map((all, i) => (i === at ? sayOlder(all) : all)), cut };
}
