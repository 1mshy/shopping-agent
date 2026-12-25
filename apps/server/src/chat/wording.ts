// Whose wording a search of the chat's has (S§5.7 "Chat run"), from what the person had typed before it.
// The model writes every query, and code cannot know whose idea the product was. It can know whether
// the words were typed, and says no more than that: "person" where they stand together, in order, in
// one message; "assistant" where a word of them was not typed, nor nearly so; else nothing.
//
// Case, accents, dashes and other marks between words do not count, nor how letters and digits are
// spaced ("WH-1000XM5", "wh1000 xm5"). Two numbers side by side are not one number, a decimal is not
// its parts, and a "+" at the end of a word belongs to it ("S24+" is not "S24").

export type Wording = 'person' | 'assistant';

/** The marks that a letter of the Latin, Greek and Cyrillic scripts takes: in others one makes a letter. */
const ACCENTS = /[\u0300-\u036f]/gu;
const WORD = /[\p{L}\p{N}\p{M}]+(?:(?<=\p{N})[.,](?=\p{N})[\p{L}\p{N}\p{M}]+)*/gu;

export function wordsIn(text: string): readonly string[] {
  const plain = text
    .normalize('NFKD')
    .replace(ACCENTS, '')
    .replace(/[\p{Cf}'’]/gu, '')
    .replace(/(?<=[\p{L}\p{N}])\+/gu, 'plus')
    .replaceAll('&', ' and ')
    .toLowerCase();
  return (plain.match(WORD) ?? []).map((word) => word.replaceAll(',', '.'));
}

/** Two words written as one, unless that would make one number of two. */
const joined = (before: string, word: string) =>
  /\p{N}$/u.test(before) && /^\p{N}/u.test(word) ? `${before} ${word}` : before + word;

/** Whether the words stand in the message together and in order. */
function standsIn(message: readonly string[], query: string): boolean {
  return message.some((_, start) => {
    let run = '';
    for (let i = start; i < message.length && run.length < query.length; i += 1) {
      run = joined(run, message[i] ?? '');
      if (run === query) return true;
    }
    return false;
  });
}

const LETTERS = /^\p{L}{4,}$/u;
/** Whether one of the two is the other with an ending, or with a letter wrong, missing or misplaced. */
function isNearly(a: string, b: string): boolean {
  if (!LETTERS.test(a) || !LETTERS.test(b) || Math.abs(a.length - b.length) > 2) return false;
  if (a.startsWith(b) || b.startsWith(a)) return true;
  let same = 0;
  while (same < a.length && a[same] === b[same]) same += 1;
  const [restA, restB] = [a.slice(same), b.slice(same)];
  return (
    restA.slice(1) === restB.slice(1) ||
    restA.slice(1) === restB ||
    restA === restB.slice(1) ||
    (restA[0] === restB[1] && restA[1] === restB[0] && restA.slice(2) === restB.slice(2))
  );
}

/**
 * Whose wording the query has, `messages` being the words (`wordsIn`) of each message that the person
 * had typed when the search was started. Null where that is not certain.
 */
export function wordingOf(query: string, messages: readonly (readonly string[])[]): Wording | null {
  const words = wordsIn(query);
  if (words.length === 0) return null;
  const whole = words.reduce(joined);
  if (messages.some((message) => standsIn(message, whole))) return 'person';
  const typed = messages.flat();
  // Inside other words too: some scripts put no space between two, and a person may leave one out.
  const run = messages.map((message) => message.join('')).join(' ');
  const isUntyped = (word: string) => !run.includes(word) && !typed.some((t) => isNearly(t, word));
  return words.some(isUntyped) ? 'assistant' : null;
}
