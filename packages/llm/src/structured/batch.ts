// Batches (S§5.6 batched judge, S§5.7 "bare `[]` and truncated batches are detected"): an answer
// that should hold one item per id asked is checked per id, and an array cut off mid-way gives up
// the complete items before the cut. Likeness is decided on the elements as the model sent them
// (keys in any order), never on a schema's outputs, so no output type can make a check throw.
import type { z } from 'zod';
import { clip, describeIssues, idList, MAX_DESCRIPTION, MAX_ID, schemaNames } from './describe.ts';
import {
  canonical,
  EXTRACT_LIMITS,
  parseJson,
  scanContainer,
  scanString,
  single,
  topLevel,
} from './extract.ts';
import { unwrap } from './schema.ts';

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
 * - `conflicting_answers`: an id answered validly in the first answer and in the repair,
 *   differently: it stands as neither and is missing.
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

export function assertDistinctIds(ids: readonly string[]): void {
  if (new Set(ids).size !== ids.length) throw new RangeError('a batch asks for an id twice');
}

export function checkBatch<S extends z.ZodType>(
  spec: BatchSpec<S>,
  elements: readonly unknown[],
  answer: BatchAnswer = 'first',
  names: ReadonlySet<string> = schemaNames(spec.item),
): BatchCheck<z.output<S>> {
  assertDistinctIds(spec.ids);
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
    issue(
      how,
      id,
      index,
      `${where}: id ${JSON.stringify(id)} is given more than once${alike ? ', alike' : ', differently'}`,
    );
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

/** What was wrong with a batch answer, for a repair message or a miss; bounded, no model text. */
export function describeBatch(check: BatchCheck<unknown>, asked: number): string {
  const parts = [
    `it has valid items for ${asked - check.missing.length} of the ${asked} ids asked.`,
  ];
  if (check.missing.length > 0) parts.push(`Missing ids: ${idList(check.missing)}.`);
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

const WHITESPACE = new Set([' ', '\t', '\n', '\r']);
const skip = (text: string, i: number) => {
  let j = i;
  while (j < text.length && WHITESPACE.has(text[j] ?? '')) j++;
  return j;
};

/**
 * Just past the JSON value at `i`, or -1 when it is cut (or too deep). A number or literal is only
 * complete once a delimiter follows it: `[1, 2` may have been `[1, 23`.
 */
function valueEnd(text: string, i: number, maxDepth: number): number {
  const ch = text[i];
  if (ch === '{' || ch === '[') {
    const scan = scanContainer(text, i, maxDepth);
    return 'end' in scan ? scan.end : -1;
  }
  if (ch === '"') return scanString(text, i);
  let j = i;
  while (j < text.length && !',]}'.includes(text[j] ?? '') && !WHITESPACE.has(text[j] ?? '')) j++;
  return j < text.length && j > i ? j : -1;
}

/** The complete elements of the array opening at `open`, up to the cut or the close. */
function elements(text: string, open: number, depth: number): unknown[] {
  const out: unknown[] = [];
  let i = open + 1;
  for (;;) {
    i = skip(text, i);
    const ch = text[i];
    if (ch === undefined || ch === ']') return out;
    if (ch === ',') {
      i++;
      continue;
    }
    const end = valueEnd(text, i, EXTRACT_LIMITS.maxDepth - depth);
    if (end === -1) return out;
    const parsed = parseJson(text.slice(i, end));
    if (!parsed.ok || !parsed.exact) return out;
    out.push(parsed.value);
    i = end;
  }
}

/** The array under `key` of the top-level object opening at `open`, read up to the cut. */
function wrapped(text: string, open: number, key: string): unknown[] {
  let i = open + 1;
  for (let props = 0; props < 1024; props++) {
    i = skip(text, i);
    if (text[i] !== '"') return [];
    const keyEnd = scanString(text, i);
    if (keyEnd === -1) return [];
    const name = parseJson(text.slice(i, keyEnd));
    i = skip(text, keyEnd);
    if (text[i] !== ':') return [];
    i = skip(text, i + 1);
    if (name.ok && name.value === key) return text[i] === '[' ? elements(text, i, 2) : [];
    const end = valueEnd(text, i, EXTRACT_LIMITS.maxDepth - 1);
    if (end === -1) return [];
    i = skip(text, end);
    if (text[i] !== ',') return [];
    i++;
  }
  return [];
}

/**
 * The complete elements of an answer cut off mid-way. The property it keeps: for any cut of a
 * reply, the elements are a prefix of the items a full parse of the whole reply reads on the same
 * rung (`wrapKey` as the rung sent it). So it reads:
 * - a reply with no value cut open: as the full parse would (`extractJson`'s rules, then unwrap);
 * - a top-level array cut open, with no complete value before it: its elements;
 * - a top-level object cut open, on a wrapper rung only: the elements of its `items` property
 *   (other properties before it are passed over whole; one cut before `items` gives nothing);
 * - anything else nothing: a wrapper cut open on the text rung (more keys could follow, and the
 *   full parse unwraps only an object of one key), a complete value before the cut one (the full
 *   parse would find two), an element holding an integer it cannot read exactly, and what is past.
 * A second `items` key after the first (JSON.parse keeps the last) cannot be seen before the cut.
 * Bounded like the extractor; never evaluates anything.
 */
export function salvageArray(text: string, wrapKey: 'items' | null): unknown[] {
  const bounded = text.slice(0, EXTRACT_LIMITS.maxChars);
  const walk = topLevel(bounded);
  if (walk.overflow) return [];
  if (walk.cutAt === null) {
    const one = single(walk.values);
    if (one === null || !one.ok) return [];
    const items = unwrap(one.value, { wrapKey, rootIsArray: true });
    return Array.isArray(items) ? items : [];
  }
  if (walk.values.length > 0) return [];
  if (bounded[walk.cutAt] === '[') return elements(bounded, walk.cutAt, 1);
  return wrapKey === null ? [] : wrapped(bounded, walk.cutAt, wrapKey);
}
