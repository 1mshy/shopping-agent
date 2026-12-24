// What a shop wrote for this visitor and not about its product: a session, a token, an address, a
// place. The kept answers hold it whole and stay on this machine; `review.json` is passed on, so the
// pieces cut into it go through here first.
//
// By rule and not by judgement, so it is no proof: a name or a city in plain words on the page is
// not told from any other word. evals/search/README.md says what may be left.

/** Stands for what was taken out. */
export const HIDDEN = '[hidden]';

export interface Span {
  readonly from: number;
  readonly to: number;
}
/** Both in the order of the text. */
export interface PrivateParts {
  /** Parts of a page that hold no product data: scripts, styles, comments, hidden fields. */
  readonly blocks: readonly Span[];
  /** Single values. */
  readonly values: readonly Span[];
}

/** How far a value or an object goes at most, once its key says that it is private. */
const MAX_VALUE = 4_000;

/** Of the words of a key (`csrfToken` is two), one that makes what it holds private. */
const WORDS = new Set(
  [
    'token tokens csrf xsrf csrftoken session sessions sessionid sess sid jsessionid nonce',
    'auth authorization authenticity bearer secret password passwd pwd signature sig hmac jwt',
    'cookie cookies fingerprint uid uuid guid visitor visitorid visitors customer customerid',
    'shopper user userid username users firstname lastname fullname surname birthday',
    'email emails mail phone telephone tel ip ipaddress clientip remoteip',
    'city region province county street address streetaddress zip zipcode postal postalcode postcode',
    'lat lng lon latitude longitude geo geoip geolocation cartid deviceid clientid',
  ].flatMap((line) => line.split(' ')),
);
/** Two words of a key that do so together. */
const PAIRS = new Set([
  ...['first name', 'last name', 'full name', 'cart id', 'device id', 'client id', 'request id'],
  ...['trace id', 'ray id', 'api key', 'access key', 'remote addr'],
]);
const known = new Map<string, boolean>();
function isPrivate(key: string): boolean {
  const before = known.get(key);
  if (before !== undefined) return before;
  const words = key
    .replace(/([a-z\d])([A-Z])/g, '$1 $2')
    .toLowerCase()
    .split(/[^a-z\d]+/);
  const found = words.some((w, i) => WORDS.has(w) || PAIRS.has(`${w} ${words[i + 1]}`));
  if (known.size > 50_000) known.clear();
  known.set(key, found);
  return found;
}

/** `"key":`, `\"key\":`, `&quot;key&quot;:`, `key =`, `data-key=`. */
const KEY = /(\\{0,3}["']|&quot;)?([A-Za-z_$][\w$.-]{0,63})\1\s{0,4}[:=]\s{0,4}/g;
const QUOTE = /(\\{0,3})(["'])|&quot;/y;
const BARE = /[^\s,;&"'<>}\])]{1,200}/y;

/** Where the value that starts at `at` lies; null when there is none. */
function valueAt(text: string, at: number): Span | null {
  const end = Math.min(text.length, at + MAX_VALUE);
  QUOTE.lastIndex = at;
  const quote = QUOTE.exec(text);
  if (quote !== null) {
    const from = at + quote[0].length;
    const [, slashes, sign] = quote;
    if (sign === undefined) {
      const close = text.indexOf('&quot;', from);
      return { from, to: close < 0 || close > end ? end : close };
    }
    const deep = slashes?.length ?? 0;
    for (let i = from; i < end; i++) {
      if (text[i] !== sign) continue;
      let before = 0;
      while (before <= 8 && text[i - 1 - before] === '\\') before += 1;
      // Quoted text inside the value has more backslashes than the value's own quotes.
      if (before === deep || (deep === 0 && before % 2 === 0)) {
        return { from, to: Math.max(from, i - deep) };
      }
    }
    return { from, to: end };
  }
  if (text[at] === '{' || text[at] === '[') {
    let open = 0;
    for (let i = at; i < end; i++) {
      if (text[i] === '{' || text[i] === '[') open += 1;
      if (text[i] === '}' || text[i] === ']') open -= 1;
      if (open === 0) return { from: at + 1, to: i };
    }
    return { from: at + 1, to: end };
  }
  BARE.lastIndex = at;
  const bare = BARE.exec(text);
  return bare === null ? null : { from: at, to: at + bare[0].length };
}

/** `?name=value` and `&name=value`, but for the names that say which product or picture it is. */
const QUERY = /(?:[?&]|\\u0026)(?:amp;)?([\w.[\]-]{1,64})=([^&\s"'<>\\#;]{1,2000})/g;
const PLAIN = new Set(['variant', 'sku', 'currency', 'v', 'width', 'height', 'format', 'id']);

/** Values that are private whatever they are called. */
const ALONE = new RegExp(
  [
    '[\\w.+-]{1,64}@[\\w-]{1,63}(?:\\.[\\w-]{1,63}){1,5}',
    '(?<![\\d.])(?:\\d{1,3}\\.){3}\\d{1,3}(?![\\d.])',
    '(?<![\\w:])(?:[\\da-f]{1,4}:){5,7}[\\da-f]{1,4}(?![\\w:])',
    '(?<![\\w:])(?:[\\da-f]{1,4}:){1,6}(?::[\\da-f]{1,4}){1,6}(?![\\w:])',
    '\\beyJ[\\w-]{8,2000}\\.[\\w-]{1,2000}(?:\\.[\\w-]{0,2000})?',
    '\\b[\\da-f]{8}-(?:[\\da-f]{4}-){3}[\\da-f]{12}\\b',
  ].join('|'),
  'gi',
);
/** A run of letters and digits this long, with enough of both, is no word and no number. */
const RUN = /[A-Za-z\d]{24,}/g;
const isToken = (run: string) =>
  (run.match(/\d/g)?.length ?? 0) >= 4 && (run.match(/[A-Za-z]/g)?.length ?? 0) >= 4;

function valuesOf(text: string): Span[] {
  const values: Span[] = [];
  for (const match of text.matchAll(KEY)) {
    if (!isPrivate(match[2] as string)) continue;
    const value = valueAt(text, match.index + match[0].length);
    if (value !== null && value.to > value.from) values.push(value);
  }
  for (const match of text.matchAll(QUERY)) {
    if (PLAIN.has(match[1] as string)) continue;
    const to = match.index + match[0].length;
    values.push({ from: to - (match[2] as string).length, to });
  }
  for (const match of text.matchAll(ALONE)) {
    values.push({ from: match.index, to: match.index + match[0].length });
  }
  for (const match of text.matchAll(RUN)) {
    if (isToken(match[0])) values.push({ from: match.index, to: match.index + match[0].length });
  }
  return values;
}

const TAG = /<(?:!--|(script|style|input|meta)\b)/gi;
const CLOSE = { script: /<\/script/gi, style: /<\/style/gi } as const;
/** A `meta` that says something of the product: schema.org microdata, OpenGraph, a price. */
const STATES =
  /\bitemprop\s?=|(?:property|name)\s?=\s?["']?(?:og|product|twitter):|price|currency/i;

function blocksOf(text: string): Span[] {
  const blocks: Span[] = [];
  let at = 0;
  for (;;) {
    TAG.lastIndex = at;
    const tag = TAG.exec(text);
    if (tag === null) return blocks;
    const from = tag.index;
    const name = tag[1]?.toLowerCase();
    if (name === undefined) {
      const close = text.indexOf('-->', from);
      at = close < 0 ? text.length : close + 3;
      blocks.push({ from, to: at });
      continue;
    }
    const end = text.indexOf('>', from);
    const head = end < 0 ? text.length : end + 1;
    at = head;
    const inside = text.slice(from, Math.min(head, from + MAX_VALUE));
    if (name === 'script' || name === 'style') {
      const close = CLOSE[name];
      close.lastIndex = head;
      at = close.exec(text)?.index ?? text.length;
      if (name === 'style' || !/ld\+json/i.test(inside)) blocks.push({ from: head, to: at });
    } else if (name === 'input') {
      if (/type\s?=\s?["']?hidden/i.test(inside)) blocks.push({ from, to: head });
    } else if (!STATES.test(inside)) {
      blocks.push({ from, to: head });
    }
  }
}

/** The private parts of a shop's text; `markup` for a page, whose scripts and fields are blocks. */
export function privateParts(text: string, markup: boolean): PrivateParts {
  const order = (a: Span, b: Span) => a.from - b.from;
  return { blocks: markup ? blocksOf(text) : [], values: valuesOf(text).sort(order) };
}

const meets = (a: Span, b: Span) => a.from < b.to && b.from < a.to;

/**
 * A piece of the text, `HIDDEN` standing for each private part in it, or for as much of one as the
 * piece has. What is in `keep` stays, and the block that holds it is shown but for its values.
 */
export function piece(
  text: string,
  { from, to }: Span,
  { blocks, values }: PrivateParts,
  keep: readonly Span[],
): string {
  const here = (span: Span) => meets(span, { from, to });
  const closed = blocks.filter((b) => here(b) && !keep.some((k) => meets(b, k)));
  const hidden = [...closed, ...values.filter(here)].sort((a, b) => a.from - b.from);
  const kept = keep.filter(here).sort((a, b) => a.from - b.from);
  const out: string[] = [];
  let at = from;
  const hide = (start: number, end: number) => {
    if (end <= start) return;
    // Two hidden parts that touch are told as one.
    if (out.length === 0 || start > at) out.push(text.slice(at, start), HIDDEN);
    at = end;
  };
  for (const span of hidden) {
    let start = Math.max(span.from, at);
    const end = Math.min(span.to, to);
    for (const k of kept) {
      if (k.to <= start || k.from >= end) continue;
      hide(start, k.from);
      start = k.to;
    }
    if (end > start) hide(start, end);
  }
  return out.join('') + text.slice(at, to);
}

/**
 * The address of an answer without what is not the product's: a user, the fragment, path
 * parameters, long ids in the path, and every part of the query that the listing's own address
 * (which the file holds anyway) does not have and that does not name a variant or a currency.
 */
export function publicUrl(url: string, listing: string): string {
  const at = URL.parse(url);
  if (at === null) return HIDDEN;
  const own = URL.parse(listing);
  const path = at.pathname.replace(/;[^/]*/g, '');
  const parts = { blocks: [], values: valuesOf(path) };
  const clean =
    own?.pathname === path ? path : piece(path, { from: 0, to: path.length }, parts, []);
  const query = new URLSearchParams(
    [...at.searchParams].filter(
      ([name, value]) =>
        own?.searchParams.get(name) === value || ['variant', 'sku', 'currency'].includes(name),
    ),
  ).toString();
  return `${at.origin}${clean}${query === '' ? '' : `?${query}`}`;
}
