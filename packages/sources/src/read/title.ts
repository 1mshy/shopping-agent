// A listing's title as text (S§5.2 "Titles"). Some stores put inline formatting into a product's
// name ("Anker <b>737</b> Power Bank"); the formatting is no part of the name. Well-formed tags of
// a fixed list of inline formatting elements are removed and their content kept; `br` and `wbr`
// become one space. Everything else stays as it is: other elements, an unclosed tag, a lone `<` or
// `>`, a comparison. This tidies a name. It is not a sanitiser: a title stays untrusted text
// (S§2.7), whatever is left in it.
//
// Only for text as the store wrote it, before any entity is decoded: an escaped `&lt;b&gt;` is text
// the store meant to show. White space is left to the reader's own `cleanText`, which runs after.

const FORMATTING: ReadonlySet<string> = new Set([
  'b',
  'i',
  'em',
  'strong',
  'u',
  's',
  'small',
  'sub',
  'sup',
  'span',
  'mark',
  'font',
]);
const BREAKS: ReadonlySet<string> = new Set(['br', 'wbr']);

const LETTER = /[A-Za-z]/;
/** HTML's white space, narrower than `\s`. */
const SPACE = /[ \t\n\f\r]/;
const ATTRIBUTE_NAME = /[^ \t\n\f\r"'<>/=]/;
const UNQUOTED_VALUE = /[^ \t\n\f\r"'=<>`]/;

/** The first index from `at` on whose character is not of the class (a one-character pattern). */
function skip(text: string, at: number, characters: RegExp): number {
  let i = at;
  while (i < text.length && characters.test(text.charAt(i))) i += 1;
  return i;
}

/**
 * The index past the `>` of an opening or self-closing tag whose name ends at `at`, or -1 when what
 * follows the name is not HTML's syntax for attributes.
 */
function openingTagEnd(text: string, at: number): number {
  let i = at;
  for (;;) {
    const next = skip(text, i, SPACE);
    if (text[next] === '>') return next + 1;
    if (text[next] === '/') return text[next + 1] === '>' ? next + 2 : -1;
    const nameEnd = skip(text, next, ATTRIBUTE_NAME);
    // An attribute has a name, and white space before it.
    if (next === i || nameEnd === next) return -1;
    const equals = skip(text, nameEnd, SPACE);
    if (text[equals] !== '=') {
      i = nameEnd;
      continue;
    }
    const value = skip(text, equals + 1, SPACE);
    const quote = text[value];
    if (quote === '"' || quote === "'") {
      const close = text.indexOf(quote, value + 1);
      if (close === -1) return -1;
      i = close + 1;
    } else {
      i = skip(text, value, UNQUOTED_VALUE);
      if (i === value) return -1;
    }
  }
}

/** The listed tag that starts at `start` (a `<`): the index past it and what replaces it. */
function listedTag(text: string, start: number): { end: number; becomes: string } | null {
  const closing = text[start + 1] === '/';
  const nameStart = closing ? start + 2 : start + 1;
  const nameEnd = skip(text, nameStart, LETTER);
  const name = text.slice(nameStart, nameEnd).toLowerCase();
  const isBreak = BREAKS.has(name);
  if (!isBreak && !FORMATTING.has(name)) return null;
  let end: number;
  if (closing) {
    const i = skip(text, nameEnd, SPACE);
    end = text[i] === '>' ? i + 1 : -1;
  } else {
    end = openingTagEnd(text, nameEnd);
  }
  return end === -1 ? null : { end, becomes: isBreak ? ' ' : '' };
}

/**
 * The title without its listed tags. Linear in the length: only a quoted value reads past a `<`, so
 * attempts from several `<` overlap only while each is outside quotes, in "…" or in '…', and a quote
 * character never brings two of them into the same state: at most three read any one character.
 */
export function titleText(text: string): string;
export function titleText(text: string | null): string | null;
export function titleText(text: string | null): string | null {
  if (text === null) return null;
  let out = '';
  let copied = 0;
  let i = text.indexOf('<');
  while (i !== -1) {
    const tag = listedTag(text, i);
    if (tag === null) {
      i = text.indexOf('<', i + 1);
      continue;
    }
    out += text.slice(copied, i) + tag.becomes;
    copied = tag.end;
    i = text.indexOf('<', copied);
  }
  return out + text.slice(copied);
}
