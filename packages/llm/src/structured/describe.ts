// Bounded, plain descriptions of what was wrong with a reply: what a repair message, a miss and a
// batch issue say. They carry zod's issue paths and messages, capped, and ids, capped; never the
// model's output itself.
import type { z } from 'zod';

const MAX_ISSUES = 8;
const MAX_MESSAGE = 160;
const MAX_IDS = 50;
export const MAX_ID = 64;
export const MAX_DESCRIPTION = 1500;

/** At most `max` characters, marked when cut. */
export function clip(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, Math.max(0, max - 1))}…`;
}

const IDENTIFIER = /^[A-Za-z_$][\w$]*$/;

/** `items[2].price`; a key that is not an identifier in brackets, capped. */
export function pathText(root: string, path: readonly PropertyKey[]): string {
  let out = root;
  for (const seg of path) {
    if (typeof seg === 'number') out += `[${seg}]`;
    else if (typeof seg === 'string' && IDENTIFIER.test(seg)) out += out === '' ? seg : `.${seg}`;
    else out += `[${JSON.stringify(clip(String(seg), 40))}]`;
  }
  return out === '' ? '(the whole value)' : out;
}

/** zod's issues as `path: message; …`, at most MAX_ISSUES of them. */
export function describeIssues(error: z.ZodError, root: string): string {
  const shown = error.issues
    .slice(0, MAX_ISSUES)
    .map((i) => `${pathText(root, i.path)}: ${clip(i.message, MAX_MESSAGE)}`);
  const more = error.issues.length - shown.length;
  return clip(`${shown.join('; ')}${more > 0 ? `; and ${more} more` : ''}`, MAX_DESCRIPTION);
}

/** `"a", "b" and 3 more`, each id capped. */
export function idList(ids: readonly string[]): string {
  const shown = ids.slice(0, MAX_IDS).map((id) => JSON.stringify(clip(id, MAX_ID)));
  const more = ids.length - shown.length;
  return `${shown.join(', ')}${more > 0 ? ` and ${more} more` : ''}`;
}
