// What a model's reply may say before it is stored (S§2.1, S§5.7 "Chat run"). A reply is words around
// placeholders, `{price:57}`; code fills those from stored rows each time the reply is read
// (segments.ts). Between them no figure stands: a number character, a currency or percent sign, a
// brace that is no placeholder, or an English number word refuses the whole reply, and so does an
// id this conversation's tools never showed, or a letter or sign against a figure that would change
// it. So every digit a person sees in a reply comes from a stored row or from code. What is checked is what is stored:
// the caller passes a reply through `storable` first.
//
// What this cannot see: a number in the words of another language, an English one the list does not
// know ("triple", "ninetynine", look-alike letters), and a claim made in words ("the cheapest
// anywhere"). The prompt forbids them; code does not know them.
//
// Pure, and linear in the length of the text.
import {
  CHAT_REFERENCE_KINDS,
  type ChatReferenceKind,
  MINOR_UNIT_CURRENCIES,
} from '@agentic-dasher/shared';
import { ASSISTANT_TEXT_MAX } from './store.ts';

export type ReplyPart =
  | { readonly text: string }
  | { readonly ref: ChatReferenceKind; readonly id: number };

/** Why a reply is refused: a closed code, which is all that is logged and recorded of it. */
export const REPLY_FAULTS = [
  'brace',
  'number',
  'currency_or_percent',
  'number_word',
  'price_touched',
  'unknown_id',
  'too_many_references',
] as const;
export type ReplyFault = (typeof REPLY_FAULTS)[number];

/** Placeholders one reply may hold: each is read from the database whenever the reply is shown. */
export const MAX_REFERENCES = 64;

/** The ids a reply may name, by what they are of. */
export interface KnownIds {
  readonly listing: ReadonlySet<number>;
  readonly search: ReadonlySet<number>;
  readonly watch: ReadonlySet<number>;
  readonly proposal: ReadonlySet<number>;
  /** The searches whose query may be shown (slots.ts), and those that have counts. */
  readonly asked: ReadonlySet<number>;
  readonly counted: ReadonlySet<number>;
}

const ID_OF = {
  listing: 'listing',
  store: 'listing',
  price: 'listing',
  headline: 'search',
  watch: 'watch',
  proposal: 'proposal',
  asked: 'asked',
  shops: 'counted',
  qualified: 'counted',
  found: 'counted',
} as const satisfies Record<ChatReferenceKind, keyof KnownIds>;

const PLACEHOLDER = new RegExp(`\\{(${CHAT_REFERENCE_KINDS.join('|')}):([1-9][0-9]{0,15})\\}`, 'g');
/** Numbers of any script, and the emoji that picture one and are no `\p{N}`. */
const NUMBER = /[\p{N}\u{1F51E}\u{1F51F}\u{1F4AF}]/u;
const CURRENCY_OR_PERCENT = /[\p{Sc}%٪؉؊‰‱]/u;
/** The summary step's list less "one", "once" and "single", with the plurals that are amounts. */
export const NUMBER_WORDS: readonly string[] = [
  ...['zero', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten', 'eleven'],
  ...['twelve', 'thirteen', 'fourteen', 'fifteen', 'sixteen', 'seventeen', 'eighteen', 'nineteen'],
  ...['twenty', 'thirty', 'forty', 'fifty', 'sixty', 'seventy', 'eighty', 'ninety'],
  ...['hundred', 'thousand', 'million', 'billion', 'dozen'].flatMap((w) => [w, `${w}s`]),
  ...['half', 'double', 'twice', 'thrice'],
];
/** One of these as a word of letters, so that an underscore beside it (`_nine_`) hides nothing. */
const asWord = (words: readonly string[]) =>
  new RegExp(`(?<!\\p{L})(?:${words.join('|')})(?!\\p{L})`, 'iu');
const NUMBER_WORD = asWord(NUMBER_WORDS);
const EACH_NUMBER_WORD = NUMBER_WORDS.map((word) => ({ word, is: asWord([word]) }));

/**
 * What shows nothing by itself or only marks the letter before it; line breaks and tabs stay. The
 * blank Braille cell is named: to Unicode it is a symbol like the cells that show dots.
 */
const UNSEEN = /[\p{Cf}\p{Default_Ignorable_Code_Point}\p{M}\u2800]|(?![\n\t])\p{Cc}/gu;
/** Text as written, less its unseen characters and loose marks: folding first would join a mark to its letter. */
export const unmarked = (words: string) => words.replace(UNSEEN, '');
/**
 * As a person reads it: unseen characters and loose marks gone, compatibility forms undone (㏠,
 * ｎｉｎｅ). An accented letter stays one: "tên", a name in Vietnamese, is not "ten".
 */
const bare = (words: string) => unmarked(words).normalize('NFKC');
/** Text without its unseen characters, its marks kept: in Thai or Khmer they tell words apart. */
export const seen = (words: string) =>
  words.replace(UNSEEN, (c) => (/^(?!\p{Default_Ignorable_Code_Point})\p{M}$/u.test(c) ? c : ''));
const marked = (words: string) => seen(words).normalize('NFKC');

/** Whether text holds a number, in digits or in an English word. */
export function bearsNumber(text: string): boolean {
  const both = `${text}\n${bare(text)}`;
  return NUMBER.test(both) || NUMBER_WORD.test(both);
}
/** Whether it holds what no reply may but a number: a currency or percent sign, a brace, an emoji of one. */
export const bearsSign = (text: string): boolean =>
  /[{}\u{1F51E}\u{1F51F}\u{1F4AF}]/u.test(text) ||
  CURRENCY_OR_PERCENT.test(`${text}\n${bare(text)}`);

/** The placeholders that show a figure, or a name that may hold one. */
const SHOWS_FIGURE: ReadonlySet<ChatReferenceKind> = new Set([
  'price',
  'headline',
  'asked',
  'shops',
  'qualified',
  'found',
]);
/**
 * What would scale or sign a figure it stands against: a letter, a mathematical sign, a hyphen or a
 * dash that reads as a minus. An em dash is punctuation.
 */
const SCALES = /^(?!\u2014)[\p{L}\p{Sm}\p{Pd}]$/u;
/** Letters of the scripts written without spaces between words, where a word must touch a figure. */
const UNSPACED =
  /^(?=\p{L})[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\p{Script=Thai}\p{Script=Lao}\p{Script=Khmer}\p{Script=Myanmar}]$/u;
/**
 * The words of those scripts that may still not touch one: they scale it (ten, hundred, thousand and
 * up, times) or name a currency. Closed lists, kept short, and only lists: they know no digit (九),
 * no fraction, percentage or discount (半, 折, 割, 成), no coin (分, 角, 毛), no unit (キロ), no
 * "times" but 倍 and 배, and no currency but these. They go by letters, so they also refuse an honest
 * word that begins or ends with one: "{price:57}十分划算", "a very good deal", and "{price:57}만", "only".
 */
const oneOf = (words: readonly string[]) =>
  `(?:${words.map((word) => word.normalize('NFKC')).join('|')})`;
const SCALE = oneOf([
  ...'十百千万萬亿億兆拾佰仟倍십백천만억조',
  ...['สิบ', 'ร้อย', 'พัน', 'หมื่น', 'แสน', 'ล้าน'],
  ...['ສິບ', 'ຮ້ອຍ', 'ພັນ', 'ໝື່ນ', 'ແສນ', 'ລ້ານ'],
  ...['ដប់', 'រយ', 'ពាន់', 'ម៉ឺន', 'សែន', 'លាន'],
  ...['ဆယ်', 'ရာ', 'ထောင်', 'သောင်း', 'သိန်း', 'သန်း'],
]);
const CURRENCY = oneOf([
  ...'元圆圓円块塊원엔',
  ...['美元', '美金', '米ドル', '日元', '日圆', '日圓', '日本円', '欧元', '歐元', '英镑', '英鎊'],
  ...['加元', '澳元', '港元', '港币', '港幣', '台币', '台幣', '韩元', '韓元', '人民币', '人民幣'],
  ...['ドル', 'ユーロ', 'ポンド', 'ウォン', 'セント', '달러', '유로', '위안', '파운드', '센트'],
  ...['บาท', 'สตางค์', 'ดอลลาร์', 'ยูโร', 'เยน', 'ปอนด์', 'ກີບ', 'រៀល', 'ကျပ်'],
]);
/** Minus, which counts before a figure only: "{price:57}负担得起", "affordable", begins with one. */
const MINUS = oneOf(['负', '負', 'マイナス', '마이너스', 'ลบ']);
/** The word ends there: no letter of a longer one follows, nor a mark of its last letter. */
const ENDS = '(?![\\p{L}\\p{M}])';
const LISTED_BEFORE = new RegExp(`(?:${SCALE}|${CURRENCY}|${MINUS})\\p{M}*$`, 'u');
/**
 * After a figure also: 배 ("times") as a whole word, since 배송 is "delivery". And past white space a
 * scale word: with a currency word after it whatever follows ("万円です"), in an opening bracket or not;
 * alone, only as a whole word. So an honest word that begins with both is refused ("千元机", "百円ショップ").
 * เท่า ("times") is not listed: เท่านั้น, "only", begins with it.
 */
const LISTED_AFTER = new RegExp(
  `^(?:${SCALE}|${CURRENCY}|배${ENDS}|\\s+(?:\\p{Ps}?${SCALE}+\\s*${CURRENCY}|${SCALE}+${ENDS}))`,
  'u',
);
/** Those words with white space between them and the figure. */
const LISTED_APART = new RegExp(`^(?:${SCALE}|${CURRENCY}|${MINUS}|배)+\\p{M}*$`, 'u');
/**
 * A word as it is, and its letters up to its first mark on the side of the number: "k" of "k/" and of
 * "/k", "CAD" of "CAD/unit". A mark takes no word off a list. The whole word stays beside its letters so
 * that this can only add to what is refused.
 */
function besideNumber(word: string, side: 'before' | 'after'): string[] {
  const letters = word.match(/[\p{L}\p{M}]+/gu) ?? [];
  return [word, letters.at(side === 'before' ? -1 : 0) ?? ''];
}
/**
 * Whether a word with white space between it and a number changes that number: it is one of the lists
 * above, or has a sign on the side of the number ("kettle- 900"). For the name of a search (slots.ts),
 * where the number is the person's and the word beside it the model's.
 */
export function changesNumber(word: string, side: 'before' | 'after'): boolean {
  const edge = [...bare(word)].at(side === 'before' ? -1 : 0) ?? '';
  if (SCALES.test(edge) && !/\p{L}/u.test(edge)) return true;
  return [bare(word), marked(word)]
    .flatMap((w) => besideNumber(w, side))
    .some((w) => LISTED_APART.test(w) || (side === 'after' && LISTED_AFTER.test(` ${w}`)));
}
/**
 * Words in Latin letters that scale a number they stand beside, sign it or make it money, for the name
 * of a search only: no reply is checked against them. A closed list, and so never whole. A name that
 * holds one there is refused with it ("85 percent dark chocolate", a "100 yen coin"). In small letters
 * only where a capital makes a name ("14 K gold", "Grand Caravan", "Bucks", "Euro 2024"). Not listed, for the names they are in: m, mil, pound, negative, plus
 * ("iPhone 15 Plus"), dollar ("1967 dollar coin").
 */
const LATIN_AFTER = /^(?:k|bn|grand|euro|bucks|kr)$/u;
const LATIN_AFTER_ANY_CASE =
  /^(?:mille|mln|lakhs?|crores?|percent|pct|dollars|euros|cents|quid|yen|yuan|rupees|pesos|francs)$/iu;
const LATIN_BEFORE = /^minus$/iu;
const CODES: ReadonlySet<string> = new Set(MINOR_UNIT_CURRENCIES);
/** Codes that are words too: in capitals only. */
const CODE_AND_WORD = /^(?:ALL|BAM|BOB|COP|CUP|GEL|MAD|MOP|RON|RUB|SOS|TOP|TRY)$/;
/** Codes that are a brand, a gauge or a set too on that side of a number: "AMD 7600", "12 AWG". */
const NAME_BEFORE = /^(?:AED|AMD|AWG|CLP|CNY|CRC|GEL|INR|LBP|NAD|PEN|RSD)$/;
const NAME_AFTER = /^(?:AWG|ETB|KGS|PEN)$/;
/** Whether a word, its case kept, changes the bare number beside it: one of that list, or a currency's code. */
export function changesBareNumber(word: string, side: 'before' | 'after'): boolean {
  const before = side === 'before';
  return besideNumber(word, side).some((w) => {
    if (before ? LATIN_BEFORE.test(w) : LATIN_AFTER.test(w) || LATIN_AFTER_ANY_CASE.test(w))
      return true;
    const code = w.toUpperCase();
    if (!CODES.has(code) || (before ? NAME_BEFORE : NAME_AFTER).test(code)) return false;
    return w === code || !CODE_AND_WORD.test(code);
  });
}
/** A mark at the start of the words would be drawn on the figure's last digit. */
const MARK_FIRST = /^\p{M}/u;

/** The reply as words and placeholders, in order. A brace that is no placeholder stays in the words. */
export function partsOf(text: string): ReplyPart[] {
  const parts: ReplyPart[] = [];
  let at = 0;
  for (const m of text.matchAll(PLACEHOLDER)) {
    if (m.index > at) parts.push({ text: text.slice(at, m.index) });
    parts.push({ ref: m[1] as ChatReferenceKind, id: Number(m[2]) });
    at = m.index + m[0].length;
  }
  if (at < text.length) parts.push({ text: text.slice(at) });
  return parts;
}

function wordsFault(words: string): ReplyFault | null {
  if (/[{}]/.test(words)) return 'brace';
  const both = `${words}\n${bare(words)}`;
  if (NUMBER.test(both)) return 'number';
  if (CURRENCY_OR_PERCENT.test(both)) return 'currency_or_percent';
  return NUMBER_WORD.test(both) ? 'number_word' : null;
}

/**
 * Whether these words, directly before or after a figure, change how it reads. The character that
 * touches it is judged as it is drawn, and spared only when it is a letter as written: "㌔" is drawn
 * as letters and is none.
 */
function changes(words: string, side: 'before' | 'after'): boolean {
  const [last, listed] = side === 'before' ? [-1, LISTED_BEFORE] : [0, LISTED_AFTER];
  const written = [...words.replace(UNSEEN, '')].at(last) ?? '';
  const drawn = [...written.normalize('NFKC')].at(last) ?? '';
  if (SCALES.test(drawn) && !UNSPACED.test(written)) return true;
  return listed.test(bare(words)) || listed.test(marked(words));
}

/** Whether the words directly before or after a placeholder that shows a figure touch it. */
function touched(before: ReplyPart | undefined, after: ReplyPart | undefined): boolean {
  if (before && 'text' in before && changes(before.text, 'before')) return true;
  if (!after || !('text' in after)) return false;
  return MARK_FIRST.test(after.text) || changes(after.text, 'after');
}

/** Why the reply cannot be shown, or null when it can. */
export function replyFault(text: string, known: KnownIds): ReplyFault | null {
  let references = 0;
  const parts = partsOf(text);
  for (const [i, part] of parts.entries()) {
    if ('text' in part) {
      const fault = wordsFault(part.text);
      if (fault !== null) return fault;
      continue;
    }
    references += 1;
    if (references > MAX_REFERENCES) return 'too_many_references';
    if (!known[ID_OF[part.ref]].has(part.id)) return 'unknown_id';
    if (SHOWS_FIGURE.has(part.ref) && touched(parts[i - 1], parts[i + 1])) return 'price_touched';
  }
  // Once more with the placeholders taken out: one inside a number word hides it from the above.
  const joined = parts.map((part) => ('text' in part ? part.text : '')).join('');
  return NUMBER_WORD.test(bare(joined)) ? 'number_word' : null;
}

/** All that is wrong with a reply, for the one repair (repair.ts). */
export interface ReplyFaults {
  /** In the order of `REPLY_FAULTS`; empty exactly where `replyFault` is null, which is one of them. */
  readonly faults: readonly ReplyFault[];
  /**
   * The words of `NUMBER_WORDS` in it, as they stand in that list and never as the reply wrote them.
   * What reads as a short one and, folded, as a longer one is both ("four\u24E3een").
   */
  readonly numberWords: readonly string[];
}

/** The check once more, which does not stop at the first fault. It decides nothing: `replyFault` does. */
export function replyFaults(text: string, known: KnownIds): ReplyFaults {
  const parts = partsOf(text);
  const words = parts.flatMap((part) => ('text' in part ? [part.text] : []));
  const refs = parts.flatMap((part, i) => ('ref' in part ? [{ ...part, i }] : []));
  // A line break is no letter and no mark: it keeps the parts from making one word.
  const all = [...words.flatMap((w) => [w, bare(w)]), bare(words.join(''))].join('\n');
  const numberWords = EACH_NUMBER_WORD.flatMap(({ word, is }) => (is.test(all) ? [word] : []));
  const found: Record<ReplyFault, boolean> = {
    brace: words.some((w) => /[{}]/.test(w)),
    number: NUMBER.test(all),
    currency_or_percent: CURRENCY_OR_PERCENT.test(all),
    number_word: numberWords.length > 0,
    price_touched: refs.some(
      ({ ref, i }) => SHOWS_FIGURE.has(ref) && touched(parts[i - 1], parts[i + 1]),
    ),
    unknown_id: refs.some(({ ref, id }) => !known[ID_OF[ref]].has(id)),
    too_many_references: refs.length > MAX_REFERENCES,
  };
  return { faults: REPLY_FAULTS.filter((fault) => found[fault]), numberWords };
}

/** The text with these words in the place of each placeholder they are given for, the rest as written. */
export const replacing = (
  text: string,
  words: (ref: ChatReferenceKind, id: number) => string | null,
): string =>
  text.replace(
    PLACEHOLDER,
    (whole, ref: string, id: string) => words(ref as ChatReferenceKind, Number(id)) ?? whole,
  );

type IdKind = Exclude<keyof KnownIds, 'asked' | 'counted'>;
/** What the tools' results and earlier replies give ids of; the rest follows from the searches. */
const KEY_OF = new Map<string, IdKind>([
  ['listing_id', 'listing'],
  ['search_id', 'search'],
  ['watch_id', 'watch'],
  ['proposal_id', 'proposal'],
]);

/**
 * The ids a reply of this conversation may name: those the tools of this run returned, and those
 * earlier replies named (each checked here before it was stored). The tools' results are JSON code
 * built, in which store-written text is only ever a string, so no title can make an id. Of the
 * searches among them, `may` says which can be named by their query and by their counts.
 */
export function knownIds(
  results: readonly { readonly content: string; readonly isError: boolean }[],
  earlierReplies: readonly string[],
  may: Readonly<Record<'asked' | 'counted', (searchId: number) => boolean>>,
): KnownIds {
  const known: Record<IdKind, Set<number>> = {
    listing: new Set<number>(),
    search: new Set<number>(),
    watch: new Set<number>(),
    proposal: new Set<number>(),
  };
  for (const { content, isError } of results) {
    if (isError) continue;
    JSON.parse(content, (key, value: unknown) => {
      const kind = KEY_OF.get(key);
      if (kind !== undefined && typeof value === 'number') known[kind].add(value);
      return value;
    });
  }
  for (const part of earlierReplies.flatMap(partsOf)) {
    if (!('ref' in part)) continue;
    const kind = ID_OF[part.ref];
    known[kind === 'asked' || kind === 'counted' ? 'search' : kind].add(part.id);
  }
  const searches = [...known.search];
  return {
    ...known,
    asked: new Set(searches.filter(may.asked)),
    counted: new Set(searches.filter(may.counted)),
  };
}

/** The reply as the store takes it: no NUL, at most 16,384 characters, no placeholder cut in half. */
export function storable(text: string): string {
  const clean = text.replaceAll('\0', '').toWellFormed();
  const characters = [...clean];
  if (characters.length <= ASSISTANT_TEXT_MAX) return clean;
  return characters
    .slice(0, ASSISTANT_TEXT_MAX)
    .join('')
    .replace(/\{[^{}]*$/, '');
}
