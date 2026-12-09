// Batches (S§5.6 batched judge, S§5.7 "bare `[]` and truncated batches are detected"): an answer
// that should hold one item per id asked is checked per id, and an array cut off mid-way gives up
// the complete items before the cut.
import type { z } from 'zod';
import { clip, describeIssues, idList, MAX_DESCRIPTION, MAX_ID } from './describe.ts';
import { EXTRACT_LIMITS, parseJson, scanContainer, scanString } from './extract.ts';

/** What a batched ask expects: items of `item`, one per id in `ids`, the id read at `idKey`. */
export interface BatchSpec<S extends z.ZodType = z.ZodType> {
  readonly item: S;
  /** The item property holding its id, a string. */
  readonly idKey: string;
  readonly ids: readonly string[];
}

/**
 * - `unknown_id`: an item for an id not asked for; dropped.
 * - `duplicate_id`: an id given again. Copies alike stand as one; copies that differ (or of which
 *   one is invalid) stand as none, and the id is missing: the ladder cannot tell which is meant.
 * - `invalid_item`: an item that fails the item schema; its id, when readable, is missing.
 */
export interface BatchIssue {
  readonly kind: 'unknown_id' | 'duplicate_id' | 'invalid_item';
  /** The id as given, capped; null when it could not be read. */
  readonly id: string | null;
  /** The item's place in the answer. */
  readonly index: number;
  readonly description: string;
}

export interface BatchCheck<T> {
  /** The items that stand, by id, in the order the ids were asked. */
  readonly items: ReadonlyMap<string, T>;
  readonly issues: readonly BatchIssue[];
  /** Ids asked with no item standing, in the order asked. */
  readonly missing: readonly string[];
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

/** JSON with object keys sorted, to compare two copies of an item. */
function canonical(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonical).join(',')}]`;
  if (isRecord(v)) {
    const keys = Object.keys(v).sort();
    return `{${keys.map((k) => `${JSON.stringify(k)}:${canonical(v[k])}`).join(',')}}`;
  }
  return JSON.stringify(v) ?? 'null';
}

export function assertDistinctIds(ids: readonly string[]): void {
  if (new Set(ids).size !== ids.length) throw new RangeError('a batch asks for an id twice');
}

export function checkBatch<S extends z.ZodType>(
  spec: BatchSpec<S>,
  elements: readonly unknown[],
): BatchCheck<z.output<S>> {
  assertDistinctIds(spec.ids);
  const asked = new Set(spec.ids);
  const seen = new Map<string, { value: z.output<S> | null; key: string | null; clash: boolean }>();
  const issues: BatchIssue[] = [];
  elements.forEach((element, index) => {
    const parsed = spec.item.safeParse(element);
    const source = parsed.success ? parsed.data : element;
    const raw = isRecord(source) ? source[spec.idKey] : undefined;
    const id = typeof raw === 'string' ? raw : null;
    const where = `items[${index}]`;
    if (id === null || !parsed.success) {
      const description = parsed.success
        ? `${where}: no string "${spec.idKey}"`
        : describeIssues(parsed.error, where);
      issues.push({
        kind: 'invalid_item',
        id: id === null ? null : clip(id, MAX_ID),
        index,
        description,
      });
      if (id === null) return;
    }
    if (!asked.has(id)) {
      if (parsed.success) {
        const description = `${where}: ${JSON.stringify(clip(id, MAX_ID))} is not an id asked for`;
        issues.push({ kind: 'unknown_id', id: clip(id, MAX_ID), index, description });
      }
      return;
    }
    const value = parsed.success ? parsed.data : null;
    const key = parsed.success ? canonical(parsed.data) : null;
    const before = seen.get(id);
    if (before === undefined) {
      seen.set(id, { value, key, clash: false });
      return;
    }
    const alike = before.key !== null && before.key === key;
    if (!alike) before.clash = true;
    const description = `${where}: id ${JSON.stringify(clip(id, MAX_ID))} is given more than once${alike ? ', alike' : ', differently'}`;
    issues.push({ kind: 'duplicate_id', id, index, description });
  });
  const items = new Map<string, z.output<S>>();
  const missing: string[] = [];
  for (const id of spec.ids) {
    const s = seen.get(id);
    if (s !== undefined && !s.clash && s.value !== null) items.set(id, s.value);
    else missing.push(id);
  }
  return { items, issues, missing };
}

/** What was wrong with a batch answer, for a repair message or a miss; bounded. */
export function describeBatch(check: BatchCheck<unknown>, asked: number): string {
  const parts = [
    `it has valid items for ${asked - check.missing.length} of the ${asked} ids asked.`,
  ];
  if (check.missing.length > 0) parts.push(`Missing ids: ${idList(check.missing)}.`);
  for (const issue of check.issues.slice(0, 8)) parts.push(`${issue.description}.`);
  if (check.issues.length > 8) parts.push(`And ${check.issues.length - 8} more problems.`);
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

/** Where the array to salvage opens: the first `[`, or the first array value of a wrapper object. */
function arrayStart(text: string): number {
  const open = text.search(/[{[]/);
  if (open === -1 || text[open] === '[') return open;
  let i = open + 1;
  for (let props = 0; props < 64; props++) {
    i = skip(text, i);
    if (text[i] !== '"') return -1;
    i = skip(text, scanString(text, i));
    if (i <= 0 || text[i] !== ':') return -1;
    i = skip(text, i + 1);
    if (text[i] === '[') return i;
    const end = valueEnd(text, i, EXTRACT_LIMITS.maxDepth);
    if (end === -1) return -1;
    i = skip(text, end);
    if (text[i] !== ',') return -1;
    i++;
  }
  return -1;
}

/**
 * The complete elements of the array in `text` that was cut off (prose, an opening fence or a
 * wrapper object before it are passed over), up to the cut; empty when there is no array. A
 * complete array gives all its elements. Bounded like the extractor; never evaluates anything.
 */
export function salvageArray(text: string): unknown[] {
  const bounded = text.slice(0, EXTRACT_LIMITS.maxChars);
  const start = arrayStart(bounded);
  const out: unknown[] = [];
  if (start === -1) return out;
  let i = start + 1;
  for (;;) {
    i = skip(bounded, i);
    const ch = bounded[i];
    if (ch === undefined || ch === ']') return out;
    if (ch === ',') {
      i++;
      continue;
    }
    const end = valueEnd(bounded, i, EXTRACT_LIMITS.maxDepth - 1);
    if (end === -1) return out;
    const parsed = parseJson(bounded.slice(i, end));
    if (!parsed.ok) return out;
    out.push(parsed.value);
    i = end;
  }
}
