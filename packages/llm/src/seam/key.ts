// An endpoint's key as an opaque value (S§5.15): it prints, serialises and inspects as
// [REDACTED], so it cannot reach a log, an error or a run record by accident. Only an adapter
// calls reveal(), to put it on the wire.

const REDACTED = '[REDACTED]';
/** Shortest run of the key that `scrub` treats as a leak (as the wire recorder's leak check). */
const LEAK_RUN = 8;

const isWordChar = (ch: string | undefined) => ch !== undefined && /[A-Za-z0-9]/.test(ch);

/**
 * ASCII letters lower-cased, every other character kept: case folding that never changes the
 * length, so a position in the folded text is the same position in the text.
 */
const fold = (text: string) => text.replace(/[A-Z]+/g, (s) => s.toLowerCase());

export class EndpointKey {
  readonly #value: string;

  constructor(value: string) {
    this.#value = value;
  }

  /** The key itself. For the adapter's request headers only. */
  reveal(): string {
    return this.#value;
  }

  /**
   * Whether two keys hold the same value. Compare keys with this: the value is a private field,
   * which Vitest's `toEqual` (and any structural comparison) cannot see, so it calls any two keys
   * equal.
   */
  equals(other: EndpointKey): boolean {
    return this.#value === other.#value;
  }

  toString(): string {
    return REDACTED;
  }

  toJSON(): string {
    return REDACTED;
  }

  /**
   * The text with the key replaced by [REDACTED]. A key of 8 characters or more is caught in
   * every run of 8 or more of its characters (a masked echo such as `sk-...WXYZ` keeps fewer). A
   * shorter key is caught only whole and not inside a longer word, since any shorter run would hit
   * ordinary words: on a side where the key's own edge character is alphanumeric, the text beside
   * it must not be, unless it is another copy of the key. A key of 8 characters or more is found
   * whatever the case of its ASCII letters, since a provider may echo it upper- or lower-cased; a
   * shorter one (a local server's dummy key) only in its exact case, or `is` would blank "This".
   * A hidden run never ends or starts inside a surrogate pair: the whole character goes. Adapters
   * pass every provider string through this before it goes into a failure.
   */
  scrub(original: string): string {
    const anyCase = this.#value.length >= LEAK_RUN;
    const key = anyCase ? fold(this.#value) : this.#value;
    if (key.length === 0) return original;
    const text = anyCase ? fold(original) : original;
    const hidden = new Array<boolean>(text.length).fill(false);
    const bounded = (at: number, end: number) => {
      const left =
        !isWordChar(key[0]) || !isWordChar(text[at - 1]) || text.slice(at - key.length, at) === key;
      const right =
        !isWordChar(key[key.length - 1]) ||
        !isWordChar(text[end]) ||
        text.slice(end, end + key.length) === key;
      return left && right;
    };
    const hide = (piece: string, wholeWord: boolean) => {
      for (let at = text.indexOf(piece); at !== -1; at = text.indexOf(piece, at + 1)) {
        const end = at + piece.length;
        if (wholeWord && !bounded(at, end)) continue;
        hidden.fill(true, at, end);
      }
    };
    if (key.length < LEAK_RUN) hide(key, true);
    else for (let i = 0; i + LEAK_RUN <= key.length; i++) hide(key.slice(i, i + LEAK_RUN), false);
    // Widen each hidden run to whole characters: half a surrogate pair left behind is not text.
    const high = (i: number) => {
      const c = original.charCodeAt(i);
      return c >= 0xd800 && c <= 0xdbff;
    };
    const low = (i: number) => {
      const c = original.charCodeAt(i);
      return c >= 0xdc00 && c <= 0xdfff;
    };
    for (let i = 0; i < original.length; i++) {
      if (!hidden[i]) continue;
      if (high(i) && low(i + 1)) hidden[i + 1] = true;
      if (low(i) && i > 0 && high(i - 1)) hidden[i - 1] = true;
    }
    let out = '';
    for (let i = 0; i < original.length; i++) {
      if (!hidden[i]) out += original[i];
      else if (i === 0 || !hidden[i - 1]) out += REDACTED;
    }
    return out;
  }
}

// Node's util.inspect (console.log, test output) asks for this symbol.
Object.defineProperty(EndpointKey.prototype, Symbol.for('nodejs.util.inspect.custom'), {
  value: () => REDACTED,
});
