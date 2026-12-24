// The pieces of a kept answer a person needs to judge one price: the place it was read from with the
// store's own entry of what it prices, where the currency is stated, and, of a page, what a buyer
// saw. A figure alone would confirm itself, so the first other prices of the page are shown too, and
// whether the visible text holds the figure at all.
//
// Which place that is, pages.ts finds by reading the answers again with the figure changed, trying
// `sightings` in their order; here it is given. Without it the best-looking places are shown, and
// `priceFrom` says that they are no more than that.
//
// Everything here is a shop's text, cut, with what is private taken out (private.ts), and otherwise
// as it came: nothing is rendered, followed or given to a model. Whoever shows it draws it as plain
// text and marks its control characters.
import { parseDocument } from '../../../packages/sources/src/structured/bounded-parse.ts';
import { visibleNodes } from '../../../packages/sources/src/structured/visible.ts';
import { type PrivateParts, piece, privateParts, type Span } from './private.ts';

/** What the excerpts of one price hold together, at most. */
export const MAX_EXCERPT_CHARS = 6_000;
/** The longest piece from a store's id to the price beside it. */
const MAX_ENTRY = 4_000;
/** How far an id may stand from a price and still be taken to name it. */
const NEAR = 20_000;
/** Pieces of one kind from one answer. */
const PIECES = 3;
const NODES = 400_000;

export const EXCERPT_KINDS = ['source', 'currency', 'visible', 'visible_other'] as const;
/** What review.ts says of each. */
export const PRICE_FROM = ['shown', 'cut', 'likely', 'not_found'] as const;

export interface Excerpt {
  /** The answer it is from, as a place in the list given. */
  readonly answer: number;
  /**
   * `source`: the text as sent, around the price. `currency`: a statement of its currency.
   * `visible`: what a buyer sees around the figure. `visible_other`: another price a buyer sees.
   */
  readonly kind: (typeof EXCERPT_KINDS)[number];
  readonly text: string;
}
export interface Excerpts {
  readonly excerpts: readonly Excerpt[];
  /** Whether a page's visible text holds the price; null when no page was read. */
  readonly inVisibleText: boolean | null;
  readonly priceFrom: (typeof PRICE_FROM)[number];
}
/** The store's ids of what was priced. Not its brand, which names other products too. */
export interface StoreIds {
  readonly gtin: string | null;
  readonly mpn: string | null;
  readonly sku: string | null;
  /** The platform's own id of the variant. */
  readonly externalId: string | null;
}
export interface PriceSought {
  /** As it was stored. */
  readonly decimal: string;
  readonly currency: string | null;
  readonly ids: StoreIds | null;
  /** Where it was read from, in the answer at `answer` of the list given. */
  readonly place: (Span & { readonly answer: number }) | null;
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

function spans(text: string, pattern: RegExp, most = 2_000): Span[] {
  const found: Span[] = [];
  for (const match of text.matchAll(pattern)) {
    found.push({ from: match.index, to: match.index + match[0].length });
    if (found.length === most) break;
  }
  return found;
}

/** The spans with `room` around them, those that meet made one, never ending inside a character. */
function around(text: string, wanted: readonly Span[], room: number): Span[] {
  const merged: { from: number; to: number }[] = [];
  for (const { from, to } of [...wanted].sort((a, b) => a.from - b.from)) {
    const span = { from: Math.max(0, from - room), to: Math.min(text.length, to + room) };
    const last = merged.at(-1);
    if (last !== undefined && span.from <= last.to) last.to = Math.max(last.to, span.to);
    else merged.push(span);
  }
  const low = (i: number) => /[\udc00-\udfff]/.test(text[i] ?? '');
  return merged.map(({ from, to }) => ({
    from: low(from) ? from + 1 : from,
    to: low(to) ? to - 1 : to,
  }));
}

/** What comes right before a price that is stated as data: `"price":"`, `itemprop="price">`. */
const STATED = /price(?::amount)?["'\\]*\s*(?:[:>]\s*["'\\]*|content=["'])$/i;
/** The same with the attributes the other way round: `content="80.00" itemprop="price"`. */
const CONTENT = /content\s?=\s?["']?$/i;
const NAMED_AFTER = /^["']?\s[^<>]{0,80}(?:itemprop|property)\s?=\s?["'](?:og:|product:)?price\b/i;

/** The places of one id of the store's, with whether it leads its entry (`"id":…`). */
interface IdSpans {
  readonly spans: readonly Span[];
  readonly leads: boolean;
}
function idSpans(text: string, ids: StoreIds | null): IdSpans[] {
  if (ids === null) return [];
  const all: IdSpans[] = [];
  if (ids.externalId !== null && ids.externalId !== '') {
    const id = escaped(ids.externalId);
    const key =
      '["\'\\\\]{0,3}\\b(?:id|(?:variant|variation|entity|product)(?:_?id)?)["\'\\\\]{0,3}';
    const own = spans(text, new RegExp(`${key}\\s?[:=]\\s?["'\\\\]{0,3}${id}(?!\\w)`, 'gi'), 50);
    const any = own.length > 0 ? own : spans(text, new RegExp(`(?<!\\w)${id}(?!\\w)`, 'g'), 50);
    all.push({ spans: any, leads: own.length > 0 });
  }
  for (const id of [ids.sku, ids.gtin, ids.mpn]) {
    if (id === null || id.length < 3) continue;
    const pattern = new RegExp(`(?<![\\w-])${escaped(id)}(?![\\w-])`, 'g');
    all.push({ spans: spans(text, pattern, 50), leads: false });
  }
  return all.filter((one) => one.spans.length > 0);
}
/** How far a price stands from an id; behind the price of the entry before, an entry's id is far. */
const gap = (price: Span, id: Span, leads: boolean) =>
  id.to <= price.from ? price.from - id.to : id.from - price.to + (leads ? 2_000 : 0);
const nearest = (price: Span, { spans: all, leads }: IdSpans) =>
  all.reduce((a, b) => (gap(price, b, leads) < gap(price, a, leads) ? b : a));

export interface Sighting extends Span {
  /** 0: stated as a price beside an id; 1: stated as one; 2: beside an id or a sign; 3: neither. */
  readonly rank: 0 | 1 | 2 | 3;
  /** Characters to the nearest id; infinite without one. */
  readonly near: number;
}

/** Where the price's own figure stands in a text as sent, the place it was most likely read first. */
export function sightings(text: string, decimal: string, ids: StoreIds | null): Sighting[] {
  const named = idSpans(text, ids);
  const stated = ({ from, to }: Span) => {
    const before = text.slice(Math.max(0, from - 40), from);
    return (
      STATED.test(before) || (CONTENT.test(before) && NAMED_AFTER.test(text.slice(to, to + 120)))
    );
  };
  const hundredths = (
    BigInt(decimal.replace('.', '')) * (decimal.includes('.') ? 1n : 100n)
  ).toString();
  // As plain digits it is the price of a platform's JSON or it is anything.
  const digits = spans(text, alone(hundredths)).filter(stated);
  return [...spans(text, alone(written(decimal))), ...digits]
    .map((price): Sighting => {
      const near = Math.min(
        Number.POSITIVE_INFINITY,
        ...named.map((n) => gap(price, nearest(price, n), n.leads)),
      );
      const beside = near < NEAR;
      const words = text.slice(Math.max(0, price.from - 40), price.from);
      const signed = beside || /price|amount|\p{Sc}\s?$/iu.test(words);
      const rank = stated(price) ? (beside ? 0 : 1) : signed ? 2 : 3;
      return { ...price, rank, near: beside ? near : Number.POSITIVE_INFINITY };
    })
    .sort((a, b) => a.rank - b.rank || (a.near === b.near ? a.from - b.from : a.near - b.near));
}

/**
 * The price with the store's ids of it, as one span; and, where the nearest one is too far for
 * that, its place apart.
 */
function entryOf(text: string, price: Span, ids: StoreIds | null) {
  let entry: Span = price;
  let far: Span | null = null;
  for (const [i, named] of idSpans(text, ids).entries()) {
    const id = nearest(price, named);
    const both = { from: Math.min(entry.from, id.from), to: Math.max(entry.to, id.to) };
    if (both.to - both.from <= MAX_ENTRY) entry = both;
    else if (i === 0) far = id;
  }
  return { entry, far, named: entry !== price || far === null };
}

const isPage = ({ contentType, text }: { contentType: string | null; text: string }) =>
  contentType === null ? /^\s*</.test(text) : /html/i.test(contentType);

/** What a buyer sees of a page, on one line; null when it is not one, or is too much to parse. */
function visibleText(answer: { readonly contentType: string | null; readonly text: string }) {
  if (!isPage(answer)) return null;
  const parsed = parseDocument(answer.text);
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

const SIGNS = '\\p{Sc}|(?<!\\p{L})(?:kr|zł|Kč|Ft|lei|Fr|CHF|CODE)(?!\\p{L})';
const UNIT =
  /^\s?(?:(?:[kmgt]i?b|[kmg]?hz|mah|ah|[kmµ]?m|cm|in|inch|ft|[kmµ]?g|lbs?|oz|[mc]?l|[km]?wh?|[km]?v|x|fps|mbps|gbps|psi|rpm)(?![\p{L}\d])|["″”'′°%])/iu;

/**
 * Whether a figure in the visible text is an amount of money: beside a sign of one, or written with
 * its decimals and no unit after it. "500 GB" is no price of 500.00.
 */
function isMoney(text: string, { from, to }: Span, decimal: string, currency: string | null) {
  const signs = SIGNS.replace('CODE', currency ?? 'CAD');
  if (new RegExp(`(?:${signs})\\.?\\s?$`, 'u').test(text.slice(Math.max(0, from - 6), from))) {
    return true;
  }
  const after = text.slice(to, to + 12);
  if (new RegExp(`^(?:[.,][-–]{1,2})?\\s?(?:${signs})`, 'u').test(after)) return true;
  const digits = text.slice(from, to).replace(/\D/g, '').length;
  return digits > (decimal.split('.')[0]?.length ?? 0) && !UNIT.test(after);
}

/** Where a text states that its prices are in `code`: the statement alone, with its key. */
function currencySpans(text: string, code: string): Span[] {
  const q = '["\'\\\\]{0,4}';
  const value = `${q}${code}(?!\\w)${q}`;
  const first = `currency(?:_?(?:code|iso))?${q}(?:\\s?[:=]|\\scontent\\s?=)\\s?${value}`;
  const last = `content\\s?=\\s?${value}\\s(?:itemprop|property|name)\\s?=\\s?${q}[\\w:.-]{0,20}currency${q}`;
  return spans(text, new RegExp(`${first}|${last}`, 'gi'), 200).map(({ from, to }) => {
    // The start of the key: `price_`, `og:price:`.
    const before = /["'\\\w:.-]{0,24}$/.exec(text.slice(Math.max(0, from - 24), from));
    return { from: from - (before?.[0].length ?? 0), to };
  });
}

interface Answer {
  readonly contentType: string | null;
  readonly text: string | null;
}
/** An answer is asked about once for each of its prices, and is long. */
const known = new WeakMap<Answer, PrivateParts>();

/** The excerpts of a price in the answers it was read from. */
export function excerptsOf(answers: readonly Answer[], price: PriceSought): Excerpts {
  const { decimal, currency, ids, place } = price;
  const excerpts: Excerpt[] = [];
  let left = MAX_EXCERPT_CHARS;
  let inVisibleText: boolean | null = null;
  let priceFrom: Excerpts['priceFrom'] = 'not_found';
  const add = (answer: number, kind: Excerpt['kind'], text: string): boolean => {
    if (text.length > left) return false;
    left -= text.length;
    excerpts.push({ answer, kind, text });
    return true;
  };
  // The answer the price was read from first: what comes after shares the room it leaves.
  const order = [...answers.keys()].sort(
    (a, b) => Number(b === place?.answer) - Number(a === place?.answer),
  );
  for (const i of order) {
    const answer = answers[i] as Answer;
    const { contentType, text } = answer;
    if (text === null) continue;
    const parts = known.get(answer) ?? privateParts(text, isPage({ contentType, text }));
    known.set(answer, parts);
    const source = (wanted: readonly Span[], keep: readonly Span[], room = 200) =>
      around(text, wanted, room).map((span) => piece(text, span, parts, keep));

    if (place?.answer === i) {
      const { entry, far, named } = entryOf(text, place, ids);
      const whole = source([entry], [place]).every((t) => add(i, 'source', t));
      if (!whole) for (const t of source([place], [place], 120)) add(i, 'source', t);
      if (far !== null) for (const t of source([far], [far], 120)) add(i, 'source', t);
      priceFrom = whole && named ? 'shown' : 'cut';
    } else {
      const found = sightings(text, decimal, ids);
      // Beside a place that is known, another answer has a say only on the same entry of the store.
      const best = found.filter((s) => s.rank === (place === null ? found[0]?.rank : 0));
      const chosen = best.slice(0, place === null ? PIECES : 1);
      const entries = chosen.map((s) => entryOf(text, s, ids).entry);
      for (const t of source(entries, chosen)) {
        if (add(i, 'source', t) && place === null) priceFrom = 'likely';
      }
    }
    if (currency !== null) {
      const stated = currencySpans(text, currency);
      const mine = excerpts.filter((e) => e.answer === i).map((e) => e.text);
      const at = place?.answer === i ? place : null;
      const [best] =
        at === null ? stated : stated.sort((a, b) => gap(at, a, false) - gap(at, b, false));
      if (best !== undefined && !mine.some((t) => currencySpans(t, currency).length > 0)) {
        add(i, 'currency', text.slice(best.from, best.to));
      }
    }

    const visible = visibleText({ contentType, text });
    if (visible === null) continue;
    const own = spans(visible, alone(written(decimal))).filter((s) =>
      isMoney(visible, s, decimal, currency),
    );
    inVisibleText = inVisibleText === true || own.length > 0;
    const seen = privateParts(visible, false);
    const show = (kind: 'visible' | 'visible_other', wanted: readonly Span[], room: number) => {
      const first = wanted.slice(0, PIECES);
      for (const span of around(visible, first, room))
        add(i, kind, piece(visible, span, seen, first));
    };
    show('visible', own, 120);
    const others = spans(visible, OTHER).filter((o) =>
      own.every((p) => p.to <= o.from || p.from >= o.to),
    );
    show('visible_other', others, 60);
  }
  return { excerpts, inVisibleText, priceFrom };
}
