// The one count that a reply may give in a word of its own (S§5.7 "Chat run", P2-8d-f28): how many
// searches the chat has made, "I have run two searches so far: {asked:1} and {asked:2}." No placeholder
// gives it, and it was true in nearly every reply that the check left out for it. The word stands only
// where it is the number of searches that this conversation's answers have started, which code knows.
//
// Code knows no meaning, so the form is closed: the sentence is the reply's first words and holds the
// count and nothing else, or after it a list of all those searches, each by `{asked:ID}`. Any other
// sentence, and any word in it that is not listed here, is checked as before: "two more searches", "two
// searches for the kettle", "For the kettle:\nI ran two searches." (each a form that broke an earlier,
// looser rule, PR 148).
//
// What it cannot see is what the next sentence makes of it: "I ran two searches. That is per shop."

const COUNTS = ['two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten'];
const HERE = '(?:so far|in this (?:chat|conversation)|for you|already|here)';
const LEAD = '(?:(?:so far|up to now|in this (?:chat|conversation))(?: so far)?,? )?';
const DID = "I(?:['’]ve| have)?(?: now| already| so far)? (?:run|ran|made|done|completed)";
const ASKED = String.raw`\{asked:\d+\}`;
/** What may stand between two of the list. */
const THEN =
  '(?:, | and |, and | then |, then | and then |, and then | first, then )(?:for |one for )?';
const LIST = `[:,] (?:(?:first |one |all |both )?for )?(?<list>${ASKED}(?:${THEN}${ASKED})*)`;
const FORM = new RegExp(
  `^(?<before>\\s*${LEAD}${DID} )(?<count>${COUNTS.join('|')}) (?:separate |product )?searches(?: ${HERE}){0,2}(?:${LIST})?[.!](?=\\s|$)`,
  'iu',
);

/**
 * The text as the check is to read it: such a count, where it is true, as a word of the same length that
 * is no number. `started`: the searches this conversation's answers have started, this one's included.
 */
export function withCountRead(text: string, started: ReadonlySet<number>): string {
  const { before, count, list } = FORM.exec(text)?.groups ?? {};
  if (before === undefined || count === undefined) return text;
  if (COUNTS.indexOf(count.toLowerCase()) + 2 !== started.size) return text;
  if (list !== undefined) {
    const named = [...list.matchAll(/\d+/g)].map(([id]) => Number(id));
    if (named.length !== started.size) return text;
    if (![...started].every((id) => named.includes(id))) return text;
  }
  return `${before}${'x'.repeat(count.length)}${text.slice(before.length + count.length)}`;
}
