// What a model's reply may say before it is stored (S§2.1, S§5.7 "Chat run"). A reply is words around
// placeholders, `{price:57}`; code fills those from stored rows each time the reply is read
// (segments.ts). Between them no figure stands: a number character, a currency or percent sign, a
// brace that is no placeholder, or an English number word refuses the whole reply, and so does an
// id this conversation's tools never showed, or a letter or sign against a price. So every digit a
// person sees in a reply comes from a stored row or from code. What is checked is what is stored:
// the caller passes a reply through `storable` first.
//
// What this cannot see: a number in the words of another language, an English one the list does not
// know ("triple", "ninetynine", look-alike letters), and a claim made in words ("the cheapest
// anywhere"). The prompt forbids them; code does not know them.
//
// Pure, and linear in the length of the text.
import { CHAT_REFERENCE_KINDS, type ChatReferenceKind } from '@agentic-dasher/shared';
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
}

const ID_OF = {
  listing: 'listing',
  store: 'listing',
  price: 'listing',
  headline: 'search',
  watch: 'watch',
  proposal: 'proposal',
} as const satisfies Record<ChatReferenceKind, keyof KnownIds>;

const PLACEHOLDER = new RegExp(`\\{(${CHAT_REFERENCE_KINDS.join('|')}):([1-9][0-9]{0,15})\\}`, 'g');
/** Numbers of any script, and the emoji that picture one and are no `\p{N}`. */
const NUMBER = /[\p{N}\u{1F51E}\u{1F51F}\u{1F4AF}]/u;
const CURRENCY_OR_PERCENT = /[\p{Sc}%٪؉؊‰‱]/u;
/**
 * The summary step's list less "one", "once" and "single", with the plurals that are amounts; as a
 * word of letters, so that an underscore beside it (`_nine_`) hides nothing.
 */
const NUMBER_WORD =
  /(?<!\p{L})(?:zero|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety|(?:hundred|thousand|million|billion|dozen)s?|half|double|twice|thrice)(?!\p{L})/iu;

/** What shows nothing by itself or only marks the letter before it; line breaks and tabs stay. */
const UNSEEN = /[\p{Cf}\p{Default_Ignorable_Code_Point}\p{M}]|(?![\n\t])\p{Cc}/gu;
/**
 * As a person reads it: unseen characters and loose marks gone, compatibility forms undone (㏠,
 * ｎｉｎｅ). An accented letter stays one: "tên", a name in Vietnamese, is not "ten".
 */
const bare = (words: string) => words.replace(UNSEEN, '').normalize('NFKC');
/**
 * What would scale or sign a price it stands against: a letter, a mathematical sign, a hyphen or a
 * dash that reads as a minus. An em dash is punctuation.
 */
const SCALES = '(?!\u2014)[\\p{L}\\p{Sm}\\p{Pd}]';
const BEFORE_PRICE = new RegExp(`${SCALES}$`, 'u');
const AFTER_PRICE = new RegExp(`^${SCALES}`, 'u');
/** A mark at the start of the words would be drawn on the price's last digit. */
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

/** Whether the words directly before or after a price placeholder touch it. */
function touched(before: ReplyPart | undefined, after: ReplyPart | undefined): boolean {
  if (before && 'text' in before && BEFORE_PRICE.test(bare(before.text).slice(-2))) return true;
  if (!after || !('text' in after)) return false;
  return MARK_FIRST.test(after.text) || AFTER_PRICE.test(bare(after.text).slice(0, 2));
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
    if (part.ref === 'price' && touched(parts[i - 1], parts[i + 1])) return 'price_touched';
  }
  return null;
}

const KEY_OF = new Map<string, keyof KnownIds>([
  ['listing_id', 'listing'],
  ['search_id', 'search'],
  ['watch_id', 'watch'],
  ['proposal_id', 'proposal'],
]);

/**
 * The ids a reply of this conversation may name: those the tools of this run returned, and those
 * earlier replies named (each checked here before it was stored). The tools' results are JSON code
 * built, in which store-written text is only ever a string, so no title can make an id.
 */
export function knownIds(
  results: readonly { readonly content: string; readonly isError: boolean }[],
  earlierReplies: readonly string[],
): KnownIds {
  const known = {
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
    if ('ref' in part) known[ID_OF[part.ref]].add(part.id);
  }
  return known;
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
