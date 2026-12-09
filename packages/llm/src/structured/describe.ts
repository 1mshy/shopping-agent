// Bounded, plain descriptions of what was wrong with a reply: what a repair message, a miss and a
// batch issue say. They are built only from the schema's own names, the caller's ids and fixed
// wording, never from text the model wrote: the model that wrote a bad answer may have read
// untrusted listing text, and its words must not come back to it as ours. A key the schema does
// not name is "a key", an unrecognised key is counted, an array position is its index. (A message
// a caller's own refinement writes is the caller's.) Every cut is on a code-point boundary.
import { z } from 'zod';

const MAX_ISSUES = 8;
const MAX_MESSAGE = 160;
/** A batch asks for at most this many ids, each at most this long (UTF-16 units): a caller bug. */
export const MAX_IDS = 200;
export const MAX_ID = 64;
export const MAX_DESCRIPTION = 1500;

/** At most `max` UTF-16 units, cut on a code-point boundary, marked when cut; well-formed. */
export function clip(text: string, max: number): string {
  const whole = text.toWellFormed();
  if (whole.length <= max) return whole;
  let end = Math.max(0, max - 1);
  const last = whole.charCodeAt(end - 1);
  if (end > 0 && last >= 0xd800 && last <= 0xdbff) end--;
  return `${whole.slice(0, end)}…`;
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

/** Every property name a schema declares, anywhere in it: the names a description may use. */
export function schemaNames(schema: z.ZodType): ReadonlySet<string> {
  const names = new Set<string>();
  let root: unknown;
  try {
    root = z.toJSONSchema(schema, { io: 'input', unrepresentable: 'any' });
  } catch {
    return names;
  }
  const stack: unknown[] = [root];
  for (let node = stack.pop(); node !== undefined; node = stack.pop()) {
    if (Array.isArray(node)) stack.push(...node);
    else if (isRecord(node)) {
      if (isRecord(node.properties)) for (const k of Object.keys(node.properties)) names.add(k);
      stack.push(...Object.values(node));
    }
  }
  return names;
}

const IDENTIFIER = /^[A-Za-z_$][\w$]*$/;

/** `items[2].price`; a key the schema does not name is `<a key>`. */
export function pathText(root: string, path: readonly PropertyKey[], names: ReadonlySet<string>) {
  let out = root;
  for (const seg of path) {
    if (typeof seg === 'number') out += `[${seg}]`;
    else if (typeof seg !== 'string' || !names.has(seg)) out += out === '' ? '<a key>' : '.<a key>';
    else if (IDENTIFIER.test(seg)) out += out === '' ? seg : `.${seg}`;
    else out += `[${JSON.stringify(clip(seg, 40))}]`;
  }
  return out === '' ? '(the whole value)' : out;
}

/** One issue's message in fixed words: zod's own, except where zod quotes the input. */
function message(issue: z.ZodError['issues'][number]): string {
  if (issue.code === 'unrecognized_keys') {
    const n = issue.keys.length;
    return `${n} unrecognised key${n === 1 ? '' : 's'}`;
  }
  return clip(issue.message, MAX_MESSAGE);
}

/** zod's issues as `path: message; …`, at most MAX_ISSUES of them. */
export function describeIssues(error: z.ZodError, root: string, names: ReadonlySet<string>) {
  const shown = error.issues
    .slice(0, MAX_ISSUES)
    .map((i) => `${pathText(root, i.path, names)}: ${message(i)}`);
  const more = error.issues.length - shown.length;
  return clip(`${shown.join('; ')}${more > 0 ? `; and ${more} more` : ''}`, MAX_DESCRIPTION);
}

/**
 * `"a", "b"`: every id, whole, JSON-quoted. Only the caller's ids, which a batch bounds (at most
 * MAX_IDS ids of at most MAX_ID units), so the list is at most 200 × (6 × 64 + 4) = 77,600
 * characters (every character escaped as `\uXXXX`), and about 13,600 for plain ids.
 */
export function idList(ids: readonly string[]): string {
  return ids.map((id) => JSON.stringify(id)).join(', ');
}
