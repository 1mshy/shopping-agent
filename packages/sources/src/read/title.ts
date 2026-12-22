// A listing's title as text (S§5.2 "Titles"). Some stores put inline formatting into a product's
// name ("Anker <b>737</b> Power Bank"); the formatting is no part of the name. Of a fixed list of
// formatting elements, a pair of tags is removed and its content kept; `br` becomes one space and
// `wbr` nothing. Everything else stays as it is: a listed tag with no partner ("Vitamin <B>
// Komplex" is the store's text), other elements, a malformed tag, a lone `<` or `>`. This tidies a
// name. It is not a sanitiser: a title stays untrusted text (S§2.7), whatever is left in it.
//
// Only for text as the store wrote it, before any entity is decoded: an escaped `&lt;b&gt;` is text
// the store meant to show. White space is left to the caller, whose own rule runs after.

/** Not `s`, `del`, `sub` or `sup`: without the tag, their content says something else (10<sup>6</sup>). */
const FORMATTING: ReadonlySet<string> = new Set([
  'b',
  'i',
  'em',
  'strong',
  'u',
  'small',
  'span',
  'mark',
  'font',
]);
/** What each becomes: `wbr` only allows a line to break there, inside a word. */
const BREAKS: ReadonlyMap<string, string> = new Map([
  ['br', ' '],
  ['wbr', ''],
]);

const LETTER = /[A-Za-z]/;
/** HTML's white space, narrower than `\s`. */
const SPACE = /[ \t\n\f\r]/;
const ATTRIBUTE_NAME = /[^ \t\n\f\r"'<>/=]/;
const UNQUOTED_VALUE = /[^ \t\n\f\r"'=<>`]/;

interface Tag {
  /** Lower case. */
  readonly name: string;
  readonly kind: 'opening' | 'closing' | 'self-closing';
  readonly start: number;
  /** The index past its `>`. */
  readonly end: number;
}

/** The first index from `at` on whose character is not of the class (a one-character pattern). */
function skip(text: string, at: number, characters: RegExp): number {
  let i = at;
  while (i < text.length && characters.test(text.charAt(i))) i += 1;
  return i;
}

/**
 * The rest of an opening or self-closing tag whose name ends at `at`, or null when what follows the
 * name is not HTML's syntax for attributes.
 */
function openingTag(text: string, at: number): Pick<Tag, 'kind' | 'end'> | null {
  let i = at;
  for (;;) {
    const next = skip(text, i, SPACE);
    if (text[next] === '>') return { kind: 'opening', end: next + 1 };
    if (text[next] === '/') {
      return text[next + 1] === '>' ? { kind: 'self-closing', end: next + 2 } : null;
    }
    const nameEnd = skip(text, next, ATTRIBUTE_NAME);
    // An attribute has a name, and white space before it.
    if (next === i || nameEnd === next) return null;
    const equals = skip(text, nameEnd, SPACE);
    if (text[equals] !== '=') {
      i = nameEnd;
      continue;
    }
    const value = skip(text, equals + 1, SPACE);
    const quote = text[value];
    if (quote === '"' || quote === "'") {
      const close = text.indexOf(quote, value + 1);
      if (close === -1) return null;
      i = close + 1;
    } else {
      i = skip(text, value, UNQUOTED_VALUE);
      if (i === value) return null;
    }
  }
}

/** The tag of a listed element or a break that starts at `start` (a `<`), or null. */
function tagAt(text: string, start: number): Tag | null {
  const closing = text[start + 1] === '/';
  const nameStart = closing ? start + 2 : start + 1;
  const nameEnd = skip(text, nameStart, LETTER);
  const name = text.slice(nameStart, nameEnd).toLowerCase();
  if (!FORMATTING.has(name) && !BREAKS.has(name)) return null;
  if (closing) {
    const i = skip(text, nameEnd, SPACE);
    return text[i] === '>' ? { name, kind: 'closing', start, end: i + 1 } : null;
  }
  const rest = openingTag(text, nameEnd);
  return rest === null ? null : { name, start, ...rest };
}

/**
 * The tags to remove, in the title's order. A closing tag pairs with the nearest opening tag of its
 * name before it that has no partner yet, so of `<b><b>x</b>` the outer, first `<b>` is left.
 * Elements of different names need not nest properly.
 *
 * Linear in the title's length: only a quoted value reads past a `<`, so attempts from several `<`
 * overlap only while each is outside quotes, in "…" or in '…', and a quote character never brings
 * two of them into the same state: at most three read any one character.
 */
function removable(text: string): Tag[] {
  const tags: Tag[] = [];
  const unpaired = new Map<string, Tag[]>();
  const removed = new Set<Tag>();
  let i = text.indexOf('<');
  while (i !== -1) {
    const tag = tagAt(text, i);
    if (tag !== null) {
      tags.push(tag);
      if (BREAKS.has(tag.name) || tag.kind === 'self-closing') {
        removed.add(tag);
      } else if (tag.kind === 'opening') {
        const open = unpaired.get(tag.name);
        if (open === undefined) unpaired.set(tag.name, [tag]);
        else open.push(tag);
      } else {
        const partner = unpaired.get(tag.name)?.pop();
        if (partner !== undefined) removed.add(partner).add(tag);
      }
    }
    i = text.indexOf('<', tag?.end ?? i + 1);
  }
  return tags.filter((tag) => removed.has(tag));
}

/** The title without its inline formatting (see the header). */
export function titleText(text: string): string;
export function titleText(text: string | null): string | null;
export function titleText(text: string | null): string | null {
  if (text === null) return null;
  let out = '';
  let copied = 0;
  for (const tag of removable(text)) {
    out += text.slice(copied, tag.start) + (BREAKS.get(tag.name) ?? '');
    copied = tag.end;
  }
  return out + text.slice(copied);
}
