// A small strict SSE reader for the stream tests. It accepts only what the server is meant to send
// and fails on anything else: a frame is a comment line, a `retry:` line (once per stream), or
// exactly `id: <seq>`, `event: block|patch|end` and one `data: <JSON object>` line, in that order,
// each line ended by LF and the frame by a blank line. A carriage return anywhere, a second data
// line, an unknown field, or a frame cut off at the end of the body is an error.

export type Frame =
  | {
      readonly kind: 'message';
      readonly id: number;
      readonly event: 'block' | 'patch' | 'end';
      readonly data: Record<string, unknown>;
    }
  | { readonly kind: 'comment'; readonly text: string }
  | { readonly kind: 'retry'; readonly ms: number };

export function parseFrame(raw: string): Frame {
  if (raw.includes('\r')) throw new Error('a carriage return in a frame');
  const lines = raw.split('\n');
  if (lines.some((l) => l === '')) throw new Error('an empty line inside a frame');
  if (lines.length === 1 && lines[0]?.startsWith(':')) {
    return { kind: 'comment', text: (lines[0] as string).slice(1).trim() };
  }
  const retry = lines.length === 1 ? /^retry: (0|[1-9][0-9]*)$/.exec(lines[0] as string) : null;
  if (retry !== null) return { kind: 'retry', ms: Number(retry[1]) };
  if (lines.length !== 3)
    throw new Error(`a frame of ${lines.length} lines: ${JSON.stringify(raw)}`);
  const [idLine, eventLine, dataLine] = lines as [string, string, string];
  const id = /^id: ([1-9][0-9]*)$/.exec(idLine);
  const event = /^event: (block|patch|end)$/.exec(eventLine);
  if (id === null) throw new Error(`not an id line: ${JSON.stringify(idLine)}`);
  if (event === null) throw new Error(`not an event line: ${JSON.stringify(eventLine)}`);
  if (!dataLine.startsWith('data: '))
    throw new Error(`not a data line: ${JSON.stringify(dataLine)}`);
  const data: unknown = JSON.parse(dataLine.slice('data: '.length));
  if (typeof data !== 'object' || data === null || Array.isArray(data)) {
    throw new Error('the data is not a JSON object');
  }
  return {
    kind: 'message',
    id: Number(id[1]),
    event: event[1] as 'block' | 'patch' | 'end',
    data: data as Record<string, unknown>,
  };
}

const sleep = (ms: number) => new Promise<'timeout'>((r) => setTimeout(() => r('timeout'), ms));

/** Reads frames off a response body; `next` waits at most `ms` of real time for one. */
export class SseReader {
  readonly #reader: ReadableStreamDefaultReader<Uint8Array>;
  readonly #decoder = new TextDecoder();
  #buffer = '';
  #pending: ReturnType<ReadableStreamDefaultReader<Uint8Array>['read']> | null = null;
  #retries = 0;
  done = false;
  /** Every frame read so far, in order. */
  readonly frames: Frame[] = [];

  constructor(body: ReadableStream<Uint8Array> | null) {
    if (body === null) throw new Error('no body');
    this.#reader = body.getReader();
  }

  async next(ms = 30): Promise<Frame | 'eof' | 'timeout'> {
    for (;;) {
      const end = this.#buffer.indexOf('\n\n');
      if (end >= 0) {
        const frame = parseFrame(this.#buffer.slice(0, end));
        this.#buffer = this.#buffer.slice(end + 2);
        if (frame.kind === 'retry' && ++this.#retries > 1) throw new Error('retry sent twice');
        this.frames.push(frame);
        return frame;
      }
      if (this.done) {
        if (this.#buffer !== '')
          throw new Error(`a frame cut off: ${JSON.stringify(this.#buffer)}`);
        return 'eof';
      }
      this.#pending ??= this.#reader.read();
      const got = await Promise.race([this.#pending, sleep(ms)]);
      if (got === 'timeout') return 'timeout';
      this.#pending = null;
      if (got.done) this.done = true;
      else this.#buffer += this.#decoder.decode(got.value, { stream: true });
    }
  }

  /** Disconnects, as a client that goes away. */
  async cancel(): Promise<void> {
    await this.#reader.cancel();
  }

  messages(): Extract<Frame, { kind: 'message' }>[] {
    return this.frames.filter(
      (f): f is Extract<Frame, { kind: 'message' }> => f.kind === 'message',
    );
  }

  comments(): string[] {
    return this.frames.flatMap((f) => (f.kind === 'comment' ? [f.text] : []));
  }
}

/**
 * Reads until the body ends or `until` holds, letting fake time pass (`advance`) whenever nothing
 * arrives; fails after `rounds` idle rounds.
 */
export async function readAll(
  reader: SseReader,
  advance: (ms: number) => Promise<void>,
  options: { until?: (f: Frame) => boolean; stepMs?: number; rounds?: number } = {},
): Promise<void> {
  let idle = 0;
  for (;;) {
    const got = await reader.next();
    if (got === 'eof') return;
    if (got === 'timeout') {
      if (++idle > (options.rounds ?? 200)) throw new Error('the stream went quiet');
      await advance(options.stepMs ?? 1_000);
      continue;
    }
    idle = 0;
    if (options.until?.(got)) return;
  }
}
