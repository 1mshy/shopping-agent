// Whose wording a search of the chat's has (S§5.7 "Chat run"), from what the person had typed before it.
// The model writes every query, and code cannot know whose idea the product was. It can know whether
// the words were typed, and says no more than that: "person" where they stand together, in order, in
// one message; "assistant" where a word of them was not typed, nor nearly so; else nothing.
//
// Case, accents and dashes inside words do not count, nor how letters and digits are spaced
// ("WH-1000XM5", "wh1000 xm5"). Two numbers side by side are not one number, a decimal is not its
// parts, and a "+" at the end of a word belongs to it ("S24+" is not "S24"). For "person", what stands
// between the words in the message must stand between them in the query too ("Canon R, 5 lenses" is not
// "Canon R5"), and so must a sign at either end ("C#", "10²", "-5", "$50").

export type Wording = 'person' | 'assistant';

/** The marks that a letter of the Latin, Greek and Cyrillic scripts takes: in others one makes a letter. */
const ACCENTS = /[\u0300-\u036f]/gu;
const WORD = /[\p{L}\p{N}\p{M}]+(?:(?<=\p{N})[.,′](?=\p{N})[\p{L}\p{N}\p{M}]+)*/gu;
/** Text less raised and lowered figures, which compatibility makes plain ones: "10²" is not "102". */
const NOT_RAISED = /[^\u00b2\u00b3\u00b9\u2070\u2074-\u2079\u2080-\u2089]+/gu;
/** What stands in quotes. A quote right after a letter or a figure opens none: it can mean inches. */
const QUOTED = /(?<![\p{L}\p{N}"])["'‘]([^"'‘’\n]{1,200})["'’](?![\p{L}\p{N}])/gu;

/** Nothing that parts two words: white space on one line, or a dash with none around it. */
const PARTS_NOTHING = /^(?:[^\S\r\n]*|\p{Pd})$/u;
/** Marks that are no sentence's, among those that Unicode counts as punctuation. */
const SIGN = String.raw`(?!\p{Extended_Pictographic})[^\s\p{P}]|[#%&*/@\\·§¶†‡‰‱′″]`;
/** What right after a word makes another thing of it, and what right before it does. */
const SIGN_AFTER = new RegExp(
  String.raw`${SIGN}|(?<=\p{N})(?:"|\p{Pd}(?=\p{N}))|[.:](?=[\p{L}\p{N}])`,
  'uy',
);
const SIGN_BEFORE = new RegExp(
  String.raw`(?<=(${SIGN}|(?<![\p{L}\p{N}])\p{Pd}(?=\p{N})|\p{N}\p{Pd}(?=\p{N})|[.,](?=\p{N})|[\p{L}\p{N}][.:]))`,
  'uy',
);

function signAt(sign: RegExp, text: string, at: number): string {
  sign.lastIndex = at;
  const found = sign.exec(text);
  return found?.[1] ?? found?.[0] ?? '';
}

interface Read {
  readonly words: readonly string[];
  /** The words as one, with what parts them where that counts. */
  readonly line: string;
  /** Where in the line a word starts and ends, each with the sign that stands against it there. */
  readonly starts: ReadonlyMap<number, string>;
  readonly ends: ReadonlyMap<number, string>;
}

function read(text: string): Read {
  const plain = text
    .replace(NOT_RAISED, (part) => part.normalize('NFKD'))
    .replace(ACCENTS, '')
    .replace(/[“”„‟]/gu, '"')
    .replace(QUOTED, '«$1»')
    .replace(/(?<=\p{N})['’](?!\p{L})/gu, '′')
    .replace(/[\p{Cf}'’]/gu, '')
    .replace(/(?<=[\p{L}\p{N}])\+/gu, 'plus')
    .replaceAll('&', ' and ')
    .toLowerCase();
  const words: string[] = [];
  const [starts, ends] = [new Map<number, string>(), new Map<number, string>()];
  let [line, end] = ['', 0];
  for (const { 0: found, index } of plain.matchAll(WORD)) {
    const word = found.replaceAll(',', '.');
    if (words.length > 0)
      line += partOf(plain.slice(end, index), /\p{N}$/u.test(line) && /^\p{N}/u.test(word));
    end = index + found.length;
    starts.set(line.length, signAt(SIGN_BEFORE, plain, index));
    line += word;
    ends.set(line.length, signAt(SIGN_AFTER, plain, end));
    words.push(word.normalize('NFKD').replaceAll('′', ''));
  }
  return { words, line, starts, ends };
}

/** What parts two words, as it counts: between two numbers a dash and a blank do, else they would make one. */
function partOf(gap: string, numbers: boolean): string {
  if (!PARTS_NOTHING.test(gap) || (numbers && /\p{Pd}/u.test(gap))) {
    return gap.replace(/[^\S\r\n]+/gu, '').replace(/[\r\n]+/gu, '\n');
  }
  return numbers ? ' ' : '';
}

/** Whether the query's words stand in the message together, in order, and with nothing lost. */
function standsIn(message: Read, { line, starts, ends }: Read): boolean {
  if (!message.line.includes(line)) return false;
  for (const [at, sign] of message.starts) {
    const same =
      sign === starts.get(0) && message.ends.get(at + line.length) === ends.get(line.length);
    if (same && message.line.startsWith(line, at)) return true;
  }
  return false;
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

/** Two words of which one is nearly the other have one of these in common: few need be compared. */
const partsOf = (word: string) =>
  LETTERS.test(word)
    ? [`${word.slice(0, 2)}…`, `…${word.slice(-2)}`, `${word.slice(0, 1)}…${word.slice(-1)}`]
    : [];

/**
 * What a person has typed in one conversation, message by message, each read once: a conversation is
 * read whole for every look at its page, and can hold many long messages and many searches.
 */
export class Typed {
  readonly #messages: Read[] = [];
  readonly #words = new Set<string>();
  readonly #byPart = new Map<string, string[]>();
  /** The words of each message with nothing between them. */
  readonly #runs: string[] = [];
  /** Of a word of a query, how many of those were looked through in vain. */
  readonly #looked = new Map<string, number>();

  add(text: string): void {
    const message = read(text);
    this.#messages.push(message);
    this.#runs.push(message.words.join(''));
    for (const word of message.words) {
      if (this.#words.has(word)) continue;
      this.#words.add(word);
      for (const part of partsOf(word)) {
        const same = this.#byPart.get(part);
        if (same === undefined) this.#byPart.set(part, [word]);
        else same.push(word);
      }
    }
  }

  /** Typed, nearly typed, or inside other words: some scripts put no space between two. */
  #has(word: string): boolean {
    if (this.#words.has(word)) return true;
    const nearly = (part: string) => this.#byPart.get(part)?.some((typed) => isNearly(typed, word));
    if (partsOf(word).some(nearly)) return true;
    const from = this.#looked.get(word) ?? 0;
    if (this.#runs.slice(from).some((run) => run.includes(word))) return true;
    this.#looked.set(word, this.#runs.length);
    return false;
  }

  /** Whose wording the query of a search started now has. Null where that is not certain. */
  wordingOf(query: string): Wording | null {
    const asked = read(query);
    if (asked.words.length === 0) return null;
    if (this.#messages.some((message) => standsIn(message, asked))) return 'person';
    return asked.words.every((word) => this.#has(word)) ? null : 'assistant';
  }
}
