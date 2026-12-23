// The pieces of a kept answer a person needs to judge one price: where the figure stands in what the
// shop sent, and, of a page, what a buyer saw. A figure alone would confirm itself, so the first
// other prices of the page are shown too, and whether the visible text holds the figure at all.
//
// Everything here is a shop's text, cut and otherwise as it came: nothing is rendered, followed or
// given to a model. Whoever shows it draws it as plain text and marks its control characters.
import { parseDocument } from '../../../packages/sources/src/structured/bounded-parse.ts';
import { visibleNodes } from '../../../packages/sources/src/structured/visible.ts';

/** What the excerpts of one price hold together, at most. */
export const MAX_EXCERPT_CHARS = 6_000;
/** Pieces of one kind from one answer. */
const PIECES = 3;
const NODES = 400_000;

export const EXCERPT_KINDS = ['source', 'visible', 'visible_other'] as const;
export interface Excerpt {
  /** The answer it is from, as a place in the list given. */
  readonly answer: number;
  /**
   * `source`: the text as sent, around the figure. `visible`: what a buyer sees around the figure.
   * `visible_other`: another price a buyer sees.
   */
  readonly kind: (typeof EXCERPT_KINDS)[number];
  readonly text: string;
}
export interface Excerpts {
  readonly excerpts: readonly Excerpt[];
  /** Whether a page's visible text holds the figure; null when no page was read. */
  readonly inVisibleText: boolean | null;
}
interface Span {
  readonly from: number;
  readonly to: number;
}

const escaped = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
/** Not inside a longer number. */
const alone = (pattern: string) =>
  new RegExp(`(?<!\\d|\\d[.,'’\\s])(?:${pattern})(?![.,]?\\d)`, 'g');

/** A decimal as shops write it: `1599.99` is also `1,599.99`, `1.599,99`, `1 599,99`, `1599 99`. */
function written(decimal: string): string {
  const [whole = '', fraction = ''] = decimal.split('.');
  const groups = whole.replace(/\B(?=(?:\d{3})+$)/g, "[.,'’\\s]?");
  if (fraction === '') return groups;
  if (/^0+$/.test(fraction)) return `${groups}(?:\\s?[.,]\\s?0+|\\s0+)?`;
  const digits = fraction.replace(/0+$/, '');
  return `${groups}(?:\\s?[.,]\\s?|\\s)${digits}0*`;
}

function spans(text: string, pattern: RegExp, most = 500): Span[] {
  const found: Span[] = [];
  for (const match of text.matchAll(pattern)) {
    found.push({ from: match.index, to: match.index + match[0].length });
    if (found.length === most) break;
  }
  return found;
}

/** The spans with `room` around them, those that meet made one, as text. */
function pieces(text: string, wanted: readonly Span[], room: number): string[] {
  const merged: { from: number; to: number }[] = [];
  for (const { from, to } of [...wanted].sort((a, b) => a.from - b.from)) {
    const span = { from: Math.max(0, from - room), to: Math.min(text.length, to + room) };
    const last = merged.at(-1);
    if (last !== undefined && span.from <= last.to) last.to = Math.max(last.to, span.to);
    else merged.push(span);
  }
  return merged.map(({ from, to }) => {
    const low = (i: number) => /[\udc00-\udfff]/.test(text[i] ?? '');
    return text.slice(low(from) ? from + 1 : from, low(to) ? to - 1 : to);
  });
}

/** What comes right before a price a page states as data: `"price":"`, `itemprop="price">`. */
const STATED = /price(?::amount)?["'\\]*\s*(?:[:>]\s*["'\\]*|content=["'])$/i;
/** Where the figure stands in the text as sent: beside the variant's id first, then as stated data. */
function sourceSpans(
  text: string,
  decimal: string,
  ids: readonly string[],
  figures: readonly string[],
) {
  const hundredths = (
    BigInt(decimal.replace('.', '')) * (decimal.includes('.') ? 1n : 100n)
  ).toString();
  const literal = figures.filter((f) => /\d/.test(f)).map(escaped);
  const prices = spans(text, alone([written(decimal), hundredths, ...literal].join('|')));
  const named = ids.filter((id) => id.length > 3).map(escaped);
  const near = named.length === 0 ? [] : spans(text, new RegExp(named.join('|'), 'g'), 50);
  const ranked = prices.map((price) => {
    const id = near.find((n) => price.from >= n.to && price.from - n.to < 1_200);
    if (id !== undefined) return { rank: 0, span: { from: id.from, to: price.to } };
    const before = text.slice(Math.max(0, price.from - 40), price.from);
    return { rank: STATED.test(before) ? 1 : /price|amount/i.test(before) ? 2 : 3, span: price };
  });
  return ranked
    .sort((a, b) => a.rank - b.rank)
    .slice(0, PIECES)
    .map(({ span }) => span);
}

/** What a buyer sees of a page, on one line; null when it is not one, or is too much to parse. */
function visibleText(answer: { readonly contentType: string | null; readonly text: string }) {
  const { contentType, text } = answer;
  if (!(contentType === null ? /^\s*</.test(text) : /html/i.test(contentType))) return null;
  const parsed = parseDocument(text);
  if (!parsed.ok) return null;
  const parts: string[] = [];
  for (const node of visibleNodes(parsed.document, NODES, { skipScreenReaderText: true })) {
    if ('value' in node && node.nodeName === '#text') parts.push(node.value);
  }
  return parts.join(' ').replace(/\s+/g, ' ').trim();
}

const MONEY = '(?:C\\$|CA\\$|US\\$|[$€£¥]|\\b(?:CAD|USD|EUR|GBP|JPY|CHF)\\b)';
const NUMBER = "\\d{1,9}(?:[.,'’]\\d{1,3}){0,4}";
const OTHER = new RegExp(`${MONEY} ?${NUMBER}|(?<![\\d.,])${NUMBER} ?${MONEY}`, 'g');

/**
 * The excerpts of a price (`decimal`, as it was stored) in the answers it was read from. `ids` are
 * the store's own ids of what was priced, `figures` the figures its reader saw.
 */
export function excerptsOf(
  answers: readonly { readonly contentType: string | null; readonly text: string | null }[],
  price: {
    readonly decimal: string;
    readonly ids: readonly string[];
    readonly figures: readonly string[];
  },
): Excerpts {
  const excerpts: Excerpt[] = [];
  let left = MAX_EXCERPT_CHARS;
  let inVisibleText: boolean | null = null;
  const add = (answer: number, kind: Excerpt['kind'], texts: readonly string[]) => {
    for (const text of texts) {
      if (text.length > left) continue;
      left -= text.length;
      excerpts.push({ answer, kind, text });
    }
  };
  for (const [i, { contentType, text }] of answers.entries()) {
    if (text === null) continue;
    const { decimal, ids, figures } = price;
    add(i, 'source', pieces(text, sourceSpans(text, decimal, ids, figures), 200));
    const visible = visibleText({ contentType, text });
    if (visible === null) continue;
    const own = spans(visible, alone(written(decimal)));
    inVisibleText = inVisibleText === true || own.length > 0;
    add(i, 'visible', pieces(visible, own.slice(0, PIECES), 120));
    const others = spans(visible, OTHER).filter((o) =>
      own.every((p) => p.to <= o.from || p.from >= o.to),
    );
    add(i, 'visible_other', pieces(visible, others.slice(0, PIECES), 60));
  }
  return { excerpts, inVisibleText };
}
