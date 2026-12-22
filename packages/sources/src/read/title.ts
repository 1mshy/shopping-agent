// A listing's title as text (P2-R1). A store sometimes puts inline formatting into a product
// name ("Anker <b>737</b> Power Bank"); the formatting is not part of the name. This removes
// well-formed tags of a fixed list of inline formatting elements, keeping their content, and
// turns `br`/`wbr` into one space. Everything else that looks like markup stays as text,
// byte for byte: unknown or block elements, comments, a lone `<` or `>`, comparisons, a tag
// left open. It removes formatting only: it is not a sanitiser, and nothing downstream
// renders a title as HTML.
//
// Readers call it on the text as the store's data gives it, before any entity decoding they
// already do, so that an escaped `&lt;b&gt;` the store meant as visible text stays text.
// Whitespace is collapsed afterwards by the reader's own rule. One left-to-right pass: each
// attempt at a tag stops at the next `<`, so no character is scanned more than twice.

const INLINE: ReadonlySet<string> = new Set([
  'b',
  'i',
  'em',
  'strong',
  'u',
  's',
  'mark',
  'small',
  'sub',
  'sup',
  'span',
  'font',
]);
const BREAK: ReadonlySet<string> = new Set(['br', 'wbr']);

function isAsciiLetter(c: string): boolean {
  return (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z');
}

function isSpace(c: string): boolean {
  return c === ' ' || c === '\t' || c === '\n' || c === '\r' || c === '\f';
}

/**
 * The listed tag starting at `start` (a `<`): the index just past its `>` and what it
 * becomes, or null when it is not one. Never reads past the next `<`.
 */
function listedTag(text: string, start: number): { end: number; replacement: string } | null {
  let j = start + 1;
  const closing = text[j] === '/';
  if (closing) j += 1;
  const nameStart = j;
  while (j < text.length && isAsciiLetter(text[j] as string)) j += 1;
  const name = text.slice(nameStart, j).toLowerCase();
  if (name === '') return null;
  if (closing) {
    if (!INLINE.has(name)) return null;
    while (j < text.length && isSpace(text[j] as string)) j += 1;
    return text[j] === '>' ? { end: j + 1, replacement: '' } : null;
  }
  if (BREAK.has(name)) {
    while (j < text.length && isSpace(text[j] as string)) j += 1;
    if (text[j] === '/') j += 1;
    return text[j] === '>' ? { end: j + 1, replacement: ' ' } : null;
  }
  if (!INLINE.has(name)) return null;
  if (text[j] === '>') return { end: j + 1, replacement: '' };
  if (j >= text.length || !isSpace(text[j] as string)) return null;
  // Attributes: anything up to `>`, quoted values may hold `>`; a `<` anywhere ends the try.
  let quote: string | null = null;
  for (; j < text.length; j += 1) {
    const c = text[j] as string;
    if (c === '<') return null;
    if (quote !== null) {
      if (c === quote) quote = null;
    } else if (c === '"' || c === "'") {
      quote = c;
    } else if (c === '>') {
      return { end: j + 1, replacement: '' };
    }
  }
  return null;
}

/** A title with the listed inline formatting tags removed (`br`/`wbr` become one space). */
export function titleText(text: string): string;
export function titleText(text: string | null): string | null;
export function titleText(text: string | null): string | null {
  if (text === null || !text.includes('<')) return text;
  let out = '';
  let copied = 0;
  let i = text.indexOf('<');
  while (i !== -1) {
    const tag = listedTag(text, i);
    if (tag === null) {
      i = text.indexOf('<', i + 1);
      continue;
    }
    out += text.slice(copied, i) + tag.replacement;
    copied = tag.end;
    i = text.indexOf('<', tag.end);
  }
  return copied === 0 ? text : out + text.slice(copied);
}
