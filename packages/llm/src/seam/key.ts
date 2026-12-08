// An endpoint's key as an opaque value (S§5.15): it prints, serialises and inspects as
// [REDACTED], so it cannot reach a log, an error or a run record by accident. Only an adapter
// calls reveal(), to put it on the wire.

const REDACTED = '[REDACTED]';
/** Shortest run of the key that `scrub` treats as a leak (as the wire recorder's leak check). */
const LEAK_RUN = 8;

export class EndpointKey {
  readonly #value: string;

  constructor(value: string) {
    this.#value = value;
  }

  /** The key itself. For the adapter's request headers only. */
  reveal(): string {
    return this.#value;
  }

  toString(): string {
    return REDACTED;
  }

  toJSON(): string {
    return REDACTED;
  }

  /**
   * The text with the key, and every run of 8 or more of its characters (a masked echo such as
   * `sk-...WXYZ` keeps fewer), replaced by [REDACTED]. Adapters pass every provider message
   * through this before it goes into a failure.
   */
  scrub(text: string): string {
    const key = this.#value;
    const run = Math.min(LEAK_RUN, key.length);
    if (run === 0) return text;
    const hidden = new Array<boolean>(text.length).fill(false);
    for (let i = 0; i + run <= key.length; i++) {
      const piece = key.slice(i, i + run);
      for (let at = text.indexOf(piece); at !== -1; at = text.indexOf(piece, at + 1)) {
        hidden.fill(true, at, at + run);
      }
    }
    let out = '';
    for (let i = 0; i < text.length; i++) {
      if (!hidden[i]) out += text[i];
      else if (i === 0 || !hidden[i - 1]) out += REDACTED;
    }
    return out;
  }
}

// Node's util.inspect (console.log, test output) asks for this symbol.
Object.defineProperty(EndpointKey.prototype, Symbol.for('nodejs.util.inspect.custom'), {
  value: () => REDACTED,
});
