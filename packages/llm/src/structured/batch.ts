// Batches (S§5.6 batched judge, S§5.7 "bare `[]` and truncated batches are detected"): an answer
// that should hold one item per id asked is checked per id, and an answer cut off at the output cap
// gives up the complete items before the cut. Likeness is decided on the elements as the model sent
// them (keys in any order), never on a schema's outputs, so no output type can make a check throw.
import type { z } from 'zod';
import {
  clip,
  describeIssues,
  idList,
  MAX_DESCRIPTION,
  MAX_ID,
  MAX_IDS,
  schemaNames,
} from './describe.ts';
import { canonical, EXTRACT_LIMITS, FENCE_LINE, readOne } from './extract.ts';

/** What a batched ask expects: items of `item`, one per id in `ids`, the id read at `idKey`. */
export interface BatchSpec<S extends z.ZodType = z.ZodType> {
  readonly item: S;
  /** The item property holding its id, a string. */
  readonly idKey: string;
  readonly ids: readonly string[];
}

/** Which answer an issue is about: the first, or the one repair. */
export type BatchAnswer = 'first' | 'repair';

/**
 * - `unknown_id`: an item for an id not asked for; dropped.
 * - `repeated_id`: an id given again, alike (keys in any order); one copy stands.
 * - `duplicate_id`: an id given again differently, or once valid and once not: no copy stands and
 *   the id is missing, since the ladder cannot tell which is meant.
 * - `invalid_item`: an item that fails the item schema; its id, when readable, is missing.
 * - `conflicting_answers`: an id that stood after the first answer and that the repair gave
 *   differently (or invalidly): it stands as neither and is missing.
 */
export interface BatchIssue {
  readonly kind:
    | 'unknown_id'
    | 'repeated_id'
    | 'duplicate_id'
    | 'invalid_item'
    | 'conflicting_answers';
  readonly answer: BatchAnswer;
  /** The id as given, capped; null when it could not be read. */
  readonly id: string | null;
  /** The item's place in the answer; null for a conflict between answers. */
  readonly index: number | null;
  /** Fixed words, the schema's names and asked ids only: it may go into a repair message. */
  readonly description: string;
}

export interface BatchCheck<T> {
  readonly answer: BatchAnswer;
  /** The items that stand, by id, in the order the ids were asked. */
  readonly items: ReadonlyMap<string, T>;
  /** Each standing item's element as sent, keys sorted: how two answers are compared. */
  readonly sent: ReadonlyMap<string, string>;
  /** The asked ids the answer gave any element for, valid or not. */
  readonly mentioned: ReadonlySet<string>;
  readonly issues: readonly BatchIssue[];
  /** Ids asked with no item standing, in the order asked. */
  readonly missing: readonly string[];
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

/**
 * A caller bug, thrown: an id asked twice, more than 200 ids, or an id longer than 64 UTF-16
 * units. The bounds let a repair name every id still needed, whole.
 */
export function assertBatchIds(ids: readonly string[]): void {
  if (new Set(ids).size !== ids.length) throw new RangeError('a batch asks for an id twice');
  if (ids.length > MAX_IDS) throw new RangeError(`a batch asks for more than ${MAX_IDS} ids`);
  if (ids.some((id) => id.length > MAX_ID)) {
    throw new RangeError(`a batch id is longer than ${MAX_ID} characters`);
  }
}

export function checkBatch<S extends z.ZodType>(
  spec: BatchSpec<S>,
  elements: readonly unknown[],
  answer: BatchAnswer = 'first',
  names: ReadonlySet<string> = schemaNames(spec.item),
): BatchCheck<z.output<S>> {
  assertBatchIds(spec.ids);
  const asked = new Set(spec.ids);
  const seen = new Map<string, { value: z.output<S> | null; raw: string | null; clash: boolean }>();
  const issues: BatchIssue[] = [];
  const issue = (kind: BatchIssue['kind'], id: string | null, index: number, description: string) =>
    issues.push({ kind, answer, id: id === null ? null : clip(id, MAX_ID), index, description });
  elements.forEach((element, index) => {
    const where = `items[${index}]`;
    const rawId = isRecord(element) ? element[spec.idKey] : undefined;
    const parsed = spec.item.safeParse(element);
    const parsedId = parsed.success && isRecord(parsed.data) ? parsed.data[spec.idKey] : undefined;
    const id = typeof rawId === 'string' ? rawId : typeof parsedId === 'string' ? parsedId : null;
    const known = id !== null && asked.has(id);
    if (!parsed.success) {
      const what = describeIssues(parsed.error, where, names);
      issue('invalid_item', id, index, known ? `${what} (id ${JSON.stringify(id)})` : what);
    } else if (id === null) {
      issue('invalid_item', null, index, `${where}: no string "${spec.idKey}"`);
    }
    if (id === null) return;
    if (!known) {
      if (parsed.success) issue('unknown_id', id, index, `${where}: an id that was not asked for`);
      return;
    }
    const value = parsed.success ? parsed.data : null;
    const raw = parsed.success ? canonical(element) : null;
    const before = seen.get(id);
    if (before === undefined) {
      seen.set(id, { value, raw, clash: false });
      return;
    }
    const alike = before.raw !== null && before.raw === raw;
    if (!alike) before.clash = true;
    const how = alike ? 'repeated_id' : 'duplicate_id';
    const said = `id ${JSON.stringify(id)} is given more than once${alike ? ', alike' : ', differently'}`;
    issue(how, id, index, `${where}: ${said}`);
  });
  const items = new Map<string, z.output<S>>();
  const sent = new Map<string, string>();
  const missing: string[] = [];
  for (const id of spec.ids) {
    const s = seen.get(id);
    if (s !== undefined && !s.clash && s.value !== null && s.raw !== null) {
      items.set(id, s.value);
      sent.set(id, s.raw);
    } else missing.push(id);
  }
  return { answer, items, sent, mentioned: new Set(seen.keys()), issues, missing };
}

/**
 * What was wrong with a batch answer, for a repair message or a miss: bounded, the schema's names,
 * asked ids and fixed words only. The ids still needed are named by the repair's own request.
 */
export function describeBatch(check: BatchCheck<unknown>, stands: number, asked: number): string {
  const parts = [`it has valid items for ${stands} of the ${asked} ids asked.`];
  const unknown = check.issues.filter((i) => i.kind === 'unknown_id').length;
  if (unknown > 0) {
    parts.push(`${unknown} item${unknown === 1 ? ' has an id' : 's have ids'} not asked for.`);
  }
  const twice = [
    ...new Set(
      check.issues.flatMap((i) => (i.kind === 'duplicate_id' && i.id !== null ? [i.id] : [])),
    ),
  ];
  if (twice.length > 0) parts.push(`Given more than once, differently: ${idList(twice)}.`);
  const invalid = check.issues.filter((i) => i.kind === 'invalid_item');
  for (const i of invalid.slice(0, 8)) parts.push(`${i.description}.`);
  if (invalid.length > 8) parts.push(`And ${invalid.length - 8} more invalid items.`);
  return clip(parts.join(' '), MAX_DESCRIPTION);
}

// ---- Salvage: a strict JSON walk over a cut answer ----

type At = number | 'cut' | 'error';
const WS = new Set([' ', '\t', '\n', '\r']);
const ws = (t: string, from: number) => {
  let i = from;
  while (i < t.length && WS.has(t[i] ?? '')) i++;
  return i;
};
const SCALAR = /[-+.\w]*/y;
const LITERAL = /^(?:-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?|true|false|null)$/;

/** Just past the string at `i`; `cut` at the end of the text; `error` on a raw control character. */
function str(t: string, i: number): At {
  if (t[i] !== '"') return 'error';
  for (let j = i + 1; j < t.length; j++) {
    const c = t.charCodeAt(j);
    if (c === 0x5c) j++;
    else if (c === 0x22) return j + 1;
    else if (c < 0x20) return 'error';
  }
  return 'cut';
}

/**
 * Just past the JSON value at `from`; `cut` when the text ends inside it; `error` at the first
 * syntax error. A number or literal is complete only once something follows it (`1` may be `12`).
 */
function value(t: string, from: number, depth: number): At {
  let i = ws(t, from);
  if (i >= t.length) return 'cut';
  const open = t[i];
  if (open === '"') return str(t, i);
  if (open === '{' || open === '[') {
    if (depth >= EXTRACT_LIMITS.maxDepth) return 'error';
    const close = open === '{' ? '}' : ']';
    i = ws(t, i + 1);
    if (i >= t.length) return 'cut';
    if (t[i] === close) return i + 1;
    for (;;) {
      if (open === '{') {
        const key = str(t, i);
        if (typeof key !== 'number') return key;
        i = ws(t, key);
        if (i >= t.length) return 'cut';
        if (t[i] !== ':') return 'error';
        i++;
      }
      const end = value(t, i, depth + 1);
      if (typeof end !== 'number') return end;
      i = ws(t, end);
      if (i >= t.length) return 'cut';
      if (t[i] === close) return i + 1;
      if (t[i] !== ',') return 'error';
      i = ws(t, i + 1);
      if (i >= t.length) return 'cut';
    }
  }
  SCALAR.lastIndex = i;
  const token = SCALAR.exec(t)?.[0] ?? '';
  if (i + token.length >= t.length) return 'cut';
  return LITERAL.test(token) ? i + token.length : 'error';
}

/**
 * After the array's close: the wrapper's close if wrapped (or the end of the text before it), then
 * a tail with no bracket (a courtesy line, a closing fence), which is ignored.
 */
function closesThere(t: string, i: number, wrapped: boolean): boolean {
  let j = ws(t, i + 1);
  if (wrapped && j < t.length) {
    if (t[j] !== '}') return false;
    j++;
  }
  return !/[{}[\]]/.test(t.slice(j));
}

/**
 * The complete elements of a batch answer cut off at the output cap; called only for a reply whose
 * stop outcome is a truncation. The trimmed text, after an opening fence line if it starts with
 * one, must begin with `[` (the bare array) or with `{` whose first key is `items` holding an array
 * (the wrapper the ladder asked for): prose before it gives nothing. From there the walk is strict
 * JSON, and complete elements are returned only if it ends by running out of text: a syntax error
 * anywhere before the end, an element with a number rule C refuses or a key given twice, or a
 * bracket after the array's (and wrapper's) close, gives nothing; a bracket-free tail after the
 * close (a courtesy line, a closing fence) is ignored and the whole array returned.
 * The property: every element returned is one the model wrote complete, in order, in the one array
 * the ladder asked for; and for a reply whose full parse (the extractor's rules, then the wrapper
 * rule) gives the ladder an array, salvage of any cut of it is a prefix of that array. A cut that
 * ends inside the asked array is byte for byte such a cut, whatever was to follow it.
 */
export function salvageArray(text: string): unknown[] {
  let t = text.slice(0, EXTRACT_LIMITS.maxChars).trimStart();
  if (FENCE_LINE.test(t)) {
    const newline = t.indexOf('\n');
    if (newline === -1) return [];
    t = t.slice(newline + 1).trimStart();
  }
  const wrapped = t[0] === '{';
  let i = 0;
  if (wrapped) {
    const start = ws(t, 1);
    const key = str(t, start);
    if (typeof key !== 'number' || t.slice(start, key) !== '"items"') return [];
    i = ws(t, key);
    if (t[i] !== ':') return [];
    i = ws(t, i + 1);
  }
  if (t[i] !== '[') return [];
  const out: unknown[] = [];
  i = ws(t, i + 1);
  if (i >= t.length) return out;
  if (t[i] === ']') return closesThere(t, i, wrapped) ? out : [];
  for (;;) {
    const end = value(t, i, wrapped ? 2 : 1);
    if (end === 'cut') return out;
    if (end === 'error') return [];
    const element = readOne(t.slice(i, end));
    if (element === null || !element.ok) return [];
    out.push(element.value);
    i = ws(t, end);
    if (i >= t.length) return out;
    if (t[i] === ']') return closesThere(t, i, wrapped) ? out : [];
    if (t[i] !== ',') return [];
    i = ws(t, i + 1);
    if (i >= t.length) return out;
  }
}
