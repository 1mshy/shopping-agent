// The number of searches the assistant says it made, taken out of the last writing (S§5.7 "Chat run",
// P2-8d-f19): "I have run two searches in this chat" becomes "I have run searches in this chat". No
// placeholder gives that number, and more than half of the replies that a rewrite did not save died of
// it (live, P2-8d-f16: 27 of 51). Code puts no word in, and what is left goes through the whole check.
//
// It knows closed lists of English words and no meaning. One lists the forms at a sentence's head that it
// changes; the others list words beside such a sentence that lean on the number ("not", "only", "in
// total", "if", a limit, a comparison), and a text with one of those is left alone, as is one with a
// question before it, an open quotation or a second such sentence. Left alone, it is refused as before.
// What is on no list is not seen, and the text is changed all the same: "Both found ...", "Neither ...",
// "The former ...", "That is a small number.", a correction in other words ("No, that was a mistake on
// my part."). It counts nothing itself and does not know how many searches there were.
import type { ReplyFault } from './reply.ts';

/** Any of these; one string may hold several, parted by `|`. */
const words = (...list: readonly string[]) => `(?:${list.join('|')})`;

/** Two and more, as one word or in digits. "twenty-two" and "two hundred" are more than one word. */
const COUNTS = [
  ...['two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten', 'eleven', 'twelve'],
  ...['thirteen', 'fourteen', 'fifteen', 'sixteen', 'seventeen', 'eighteen', 'nineteen', 'twenty'],
  ...['thirty', 'forty', 'fifty', 'sixty', 'seventy', 'eighty', 'ninety'],
];
const COUNT = words(...COUNTS, '[2-9]', '[1-9][0-9]');
const MARK = String.raw`\*{1,3}|_{1,3}`;
/** Emphasis around the number alone goes with it; around the noun too, it stays around the noun. */
const NUMBER = `(?:(?<mark>${MARK})${COUNT}\\k<mark>|(?<open>${MARK})?${COUNT}) `;
const KIND = words('separate', 'different', 'distinct', 'product', 'web', 'shopping', 'price');
const SEARCHES = `(?:${KIND} )?searches\\k<open>`;

const HERE = words(
  '(?:in|during) (?:this|our) (?:chat|conversation|session)',
  ...['so far', 'up to now', 'until now', 'to date', 'today', 'as of now', 'since we started'],
);
const LEAD = `(?:${HERE},? ){0,2}`;
/** What may stand between the noun and the rest, and changes nothing of how many. */
const WHERE = `(?: ${words(HERE, 'for you', 'already', 'here', 'on your behalf')}){0,3}`;
const DONE = words('run', 'made', 'done', 'completed', 'performed', 'conducted', 'carried out');
const DID = words('ran', 'made', 'did', 'completed', 'performed', 'conducted', 'carried out');
const HAVE = words("(?:I|we)['’]ve", '(?:I|we) have');
const I_DID = words(`${HAVE}(?: now| already| so far)? ${DONE}`, `(?:I|we) ${DID}`);

/** What a list of the searches, or words of all of them, may begin with. */
const THEY_WERE = words(
  ...['the first', 'first', 'both for', 'all for', 'each for', 'one after', '\\{asked:', 'for'],
  ...['starting with', 'beginning with', 'namely', 'then', 'looking for', 'to find'],
  // "a lamp and a desk", "a search for a lamp"; not "a lot", "an hour".
  'an? (?=[^.;]*(?:\\band an?\\b|\\bsearch for\\b))',
  `one ${words('for', 'of', 'about', 'on', 'was', 'looking')}`,
);
const FOUND = words('found', 'returned', 'turned up', 'gave', 'came back', 'brought');
const NOT_FOUND = words(
  `${words('did', 'could')}(?: not|n['’]t) find`,
  `ha(?:ve|d)(?: not|n['’]t) found`,
  `none (?:of them )?${FOUND}`,
  'nothing',
  'no (?:exact|matching|shop|listing|offer)',
);
const WENT_ON = words(
  ...['found', 'compared', 'read', 'checked', 'looked', 'picked', 'got', 'they'],
  'the (?:best|cheapest|only|first|results?)',
);
/** How the sentence may go on: it ends, or says what the searches were for or what came of them. */
const NEXT = words(
  '[.!]?$',
  `:(?:$| ${THEY_WERE})`,
  ` ?[,;(\\u2013\\u2014] ?${THEY_WERE}`,
  ` ${words('for', 'about', 'to find', 'to look for', 'to compare', 'looking for')} (?!${words('each', 'every', 'all', 'any', 'both')}\\b)`,
  ' with (?:different|other|the same) ',
  `,? (?:and|but) ${words(NOT_FOUND, WENT_ON)}\\b`,
  `, which ${FOUND}\\b`,
);
/**
 * The forms. What stands before the number is kept, and what follows it. "My two searches found ..." and
 * "The two searches I ran ..." are none of them: there the number also says which searches are meant.
 */
const FORMS = [
  `(?<before>${LEAD}${I_DID} )${NUMBER}(?=${SEARCHES}${WHERE}${NEXT})`,
  `(?<before>)${NUMBER}(?=${SEARCHES}${WHERE} ${words('were', 'have been')} ${DONE}${WHERE}${NEXT})`,
  `(?<before>)${NUMBER}(?=${SEARCHES} ${HERE}${WHERE}:)`,
].map((form) => new RegExp(`^${form}`, 'iu'));

/** What in the same sentence would lean on the number, turn the sentence or bound it. */
const LEANS = new RegExp(
  `[?\`]|n['’]t\\b(?! f(?:ind|ound)\\b)|['’]ll\\b|\\b${words(
    `not(?! f(?:ind|ound)\\b)|none(?! (?:of them )?${FOUND})|never|nor|neither|either|without`,
    'only|just|merely|barely|simply|exactly|alone|if|whether|unless|instead|rather|than|except',
    'more|less|fewer|extra|additional|further|left|leaving|remain\\w*|short|enough|too|plenty|plus',
    'limit\\w*|allow\\w*|max\\w*|min\\w*|most|least|total\\w*|in all|altogether|overall|combined',
    'count\\w*|number\\w*|many|few|several|quota|budget|half|pair|couple|times|again|makes?',
    'both(?! for\\b)|each(?! for\\b)|every|per|apiece|an hour|a (?:day|week|month|time|minute)',
    'daily|hourly|weekly|monthly|nightly|think|believe|guess|or so|roughly|probably|perhaps|maybe',
    'would|could(?! not find\\b)|should|might|may|must|shall|will|can|cannot|need\\w*|supposed',
    'meant|planned|requested|promised|agreed|as (?:you|we|I|well)|approximately|the rest',
    'in addition|besides|apart from|on top of',
  )}\\b`,
  'iu',
);
/** After "two searches for a lamp": another share of the searches, so the number was not of all. */
const SHARE = /\b(?:one|another|single|a (?:search|last|final|further))\b/iu;
const FOR = new RegExp(`^(?:${KIND} )?searches(?:${MARK})?${WHERE},? for `, 'iu');

/** What anywhere in the text speaks of how many there were, or takes something said back. */
const SPOKEN_OF = new RegExp(
  `\\b${words(
    'how many|that many|as many|so many|number of|fewer|total|quota|limited|miscounted|counted|per',
    '(?:the|a|an|my|this|that|your) (?:count|number|limit|maximum|cap|ceiling|allowance)',
    'one (?:more|less|too|search|extra)|single search|just one|only one|no more|run out',
    '(?:for|not|to|than|was|be|of|want|wanted) one(?=[.,;!?]|$)|once(?=[.,;!?]|$)',
    '(?:run|ran|make|made|do|did) one|make (?:that|it)|all I (?:can|may|could|am)',
    '(?:none|one|some|any|searches) (?:left|remain\\w*)|daily|hourly|weekly|an hour',
    '(?:I|you|we) (?:said|told|wrote|claimed|stated|thought)|(?:was|were|am) wrong|mistaken',
    'misspoke|correction|incorrect|untrue|(?:not|is|was) (?:true|false)',
    'suppose|imagine|pretend|example|hypothetical\\w*',
  )}\\b`,
  'iu',
);
/** How the next sentence begins where it speaks of the number, or against it. */
const TAKEN_UP = new RegExp(
  `^\\s*${words(
    `(?:that|this|it|which)(?:['’]s| ${words('is|was|makes|made|leaves|left')})|that many`,
    'not|no(?=,)|or|actually|sorry|wait|more|less|one more|as|exactly|precisely|just|roughly',
    'about|every|at (?:most|least)',
  )}\\b`,
  'iu',
);
const ORDINALS = ['third', 'fourth', 'fifth', 'sixth', 'seventh', 'eighth', 'ninth', 'tenth'];

/** Whether a sentence can begin after this text: at its start, or past a full stop that ends one. */
function begins(before: string): boolean {
  const said = before.trimEnd();
  if (said === '') return true;
  // Not after a question, a colon, a heading, dots or a short form ("Inc.", "e.g.", "U.S.").
  if (!/[\p{L}\p{N})}*_][.!]$/u.test(said)) return false;
  return !/(?:^|[^\p{L}])(?:\p{L}|\p{L}\.\p{L}|etc|vs|approx|inc|ltd|corp|co|dr|mr|mrs|ms|st|no|incl)\.$/iu.test(
    said,
  );
}
/** Whether a quotation or code is open at the end of this text: what follows may be another's words. */
function opens(text: string): boolean {
  const n = (mark: RegExp) => (text.match(mark) ?? []).length;
  return (
    n(/"/g) % 2 === 1 ||
    n(/`/g) % 2 === 1 ||
    n(/[“„«]/g) !== n(/[”»]/g) ||
    /(?:^|\s)[‘']/.test(text)
  );
}

/** The text without the number of its one sentence that gives it, or null where it is left alone. */
export function withoutSearchTotal(text: string): string | null {
  const found: string[] = [];
  // Each sentence with what ends it; a line's end ends one too. A stop inside a word ends none.
  for (const m of text.matchAll(/[^\s](?:[^.!?\n]|[.!?](?!\s|$))*(?:[.!?]|(?=\n)|$)/gu)) {
    const [sentence] = m;
    const hit = FORMS.map((form) => form.exec(sentence)).find((form) => form !== null);
    if (!hit) continue;
    const before = text.slice(0, m.index);
    const after = text.slice(m.index + sentence.length);
    const kept = hit.groups?.before ?? '';
    const open = hit.groups?.open ?? '';
    const rest = sentence.slice(hit[0].length);
    if (!begins(before) || opens(before) || opens(rest)) return null;
    if (LEANS.test(rest) || (FOR.test(rest) && SHARE.test(rest)) || TAKEN_UP.test(after))
      return null;
    const count = hit[0].slice(kept.length).replace(/[*_ ]/g, '').toLowerCase();
    const most = /\d/.test(count) ? Number(count) : COUNTS.indexOf(count) + 2;
    if (ORDINALS.some((o, i) => i + 3 > most && new RegExp(`\\b${o}\\b`, 'iu').test(text)))
      return null;
    const less = `${kept}${open}${rest}`;
    found.push(
      `${before}${kept === '' ? less.charAt(0).toUpperCase() + less.slice(1) : less}${after}`,
    );
  }
  return found.length === 1 && !SPOKEN_OF.test(text) ? (found[0] ?? null) : null;
}

type Judged = { readonly reply: string; readonly fault: ReplyFault | null };
/**
 * The judge of a last writing, which also reads one it refuses without that number. The writing stands
 * so only if what is left passes the whole check; else it is refused as it was written. One that passes
 * is not touched. One with `<` or `>` may hold the repair's own marks (repair.ts) and is left alone.
 */
export const withoutTotal =
  <T extends Judged>(judge: (text: string) => T) =>
  (text: string): T & { readonly searchTotal?: true } => {
    const judged = judge(text);
    if (judged.fault === null || /[<>]/.test(text)) return judged;
    const less = withoutSearchTotal(text);
    if (less === null) return judged;
    const again = judge(less);
    return again.fault === null ? { ...again, searchTotal: true } : judged;
  };
