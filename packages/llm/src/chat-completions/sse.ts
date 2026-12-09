// Server-sent events as OpenAI-compatible servers write them (the WHATWG event-stream rules):
// bytes in, events out, whatever the chunk boundaries. UTF-8 is decoded in streaming mode, so a
// character split across chunks survives; a byte-order mark is dropped at the start only; a line
// ends at CRLF, LF or a lone CR, also when the CR and its LF arrive in different chunks. Comment
// lines (keep-alives such as `: OPENROUTER PROCESSING`) and fields other than `data` and `event`
// are ignored. No line may grow past its bound, finished or not.

export interface SseEvent {
  /** The `event:` field, or null for a data-only event. */
  readonly event: string | null;
  /** The event's `data:` lines, joined by a newline. */
  readonly data: string;
}

export class SseLimitError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SseLimitError';
  }
}

const LF = 10;
const CR = 13;

export class SseDecoder {
  readonly #maxLineChars: number;
  readonly #text = new TextDecoder('utf-8');
  /** Text after the last line end. */
  #pending = '';
  /** The previous chunk ended with a CR, so a LF opening the next one belongs to it. */
  #afterCr = false;
  #event: string | null = null;
  #data: string[] = [];

  constructor(maxLineChars: number) {
    this.#maxLineChars = maxLineChars;
  }

  /** The events completed by these bytes. Throws SseLimitError past the line bound. */
  push(bytes: Uint8Array): SseEvent[] {
    return this.#feed(this.#text.decode(bytes, { stream: true }), false);
  }

  /** The end of the stream: a last event with no blank line after it is still dispatched. */
  end(): SseEvent[] {
    return this.#feed(this.#text.decode(), true);
  }

  #feed(chunk: string, final: boolean): SseEvent[] {
    const out: SseEvent[] = [];
    let text = chunk;
    if (this.#afterCr && text.length > 0) {
      if (text.charCodeAt(0) === LF) text = text.slice(1);
      this.#afterCr = false;
    }
    let start = 0;
    for (let i = 0; i < text.length; i++) {
      const c = text.charCodeAt(i);
      if (c !== LF && c !== CR) continue;
      const line = this.#pending + text.slice(start, i);
      this.#pending = '';
      this.#line(line, out);
      if (c === CR) {
        if (i + 1 === text.length) this.#afterCr = true;
        else if (text.charCodeAt(i + 1) === LF) i++;
      }
      start = i + 1;
    }
    this.#pending += text.slice(start);
    this.#check(this.#pending);
    if (final) {
      if (this.#pending !== '') this.#line(this.#pending, out);
      this.#pending = '';
      this.#dispatch(out);
    }
    return out;
  }

  #check(line: string): void {
    if (line.length > this.#maxLineChars) {
      throw new SseLimitError(`an SSE line is longer than ${this.#maxLineChars} characters`);
    }
  }

  #line(line: string, out: SseEvent[]): void {
    if (line === '') {
      this.#dispatch(out);
      return;
    }
    this.#check(line);
    if (line.charCodeAt(0) === 0x3a) return; // `:` opens a comment
    const colon = line.indexOf(':');
    const field = colon === -1 ? line : line.slice(0, colon);
    let value = colon === -1 ? '' : line.slice(colon + 1);
    if (value.startsWith(' ')) value = value.slice(1);
    if (field === 'data') this.#data.push(value);
    else if (field === 'event') this.#event = value === '' ? null : value;
  }

  #dispatch(out: SseEvent[]): void {
    if (this.#data.length > 0) out.push({ event: this.#event, data: this.#data.join('\n') });
    this.#data = [];
    this.#event = null;
  }
}
