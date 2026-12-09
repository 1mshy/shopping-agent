// The SSE decoder of the Chat Completions adapter (WHATWG event-stream rules as servers use them):
// bytes in, events out, whatever the chunk boundaries. Every input here is synthetic.
import { describe, expect, it } from 'vitest';
import { SseDecoder, type SseEvent, SseLimitError } from '../../src/chat-completions/sse.ts';

const encoder = new TextEncoder();

/** Feeds the text as bytes cut at every given byte offset, then ends the stream. */
function decode(text: string | Uint8Array, cuts: readonly number[] = [], maxLineChars = 1 << 20) {
  const bytes = typeof text === 'string' ? encoder.encode(text) : text;
  const decoder = new SseDecoder(maxLineChars);
  const events: SseEvent[] = [];
  let from = 0;
  for (const cut of [...cuts, bytes.length]) {
    events.push(...decoder.push(bytes.subarray(from, cut)));
    from = cut;
  }
  events.push(...decoder.end());
  return events;
}

/** Every way to cut the text in two, and into single bytes. */
function everySplit(text: string): SseEvent[][] {
  const bytes = encoder.encode(text);
  const out: SseEvent[][] = [];
  for (let i = 0; i <= bytes.length; i++) out.push(decode(bytes, [i]));
  out.push(
    decode(
      bytes,
      Array.from({ length: bytes.length }, (_, i) => i),
    ),
  );
  return out;
}

describe('SseDecoder', () => {
  it('reads data-only events ended by a blank line', () => {
    expect(decode('data: {"a":1}\n\ndata: [DONE]\n\n')).toEqual([
      { event: null, data: '{"a":1}' },
      { event: null, data: '[DONE]' },
    ]);
  });

  it('gives the same events however the bytes are cut, mid-line and mid-character', () => {
    const text = 'data: {"content":"prix 12 € — ok 🎉"}\n\ndata: {"b":"ü"}\r\n\r\ndata: [DONE]\n\n';
    const want = [
      { event: null, data: '{"content":"prix 12 € — ok 🎉"}' },
      { event: null, data: '{"b":"ü"}' },
      { event: null, data: '[DONE]' },
    ];
    for (const events of everySplit(text)) expect(events).toEqual(want);
  });

  it('accepts CRLF, lone CR and LF line ends, also a CR and its LF in different chunks', () => {
    const want = [
      { event: null, data: '1' },
      { event: null, data: '2' },
      { event: null, data: '3' },
    ];
    expect(decode('data: 1\r\n\r\ndata: 2\r\rdata: 3\n\n')).toEqual(want);
    const crlf = 'data: 1\r\n\r\ndata: 2\r\n\r\ndata: 3\r\n\r\n';
    for (const events of everySplit(crlf)) expect(events).toEqual(want);
  });

  it('ignores comments, keep-alives and unknown fields, and keeps the event name', () => {
    const text = [
      ': OPENROUTER PROCESSING',
      '',
      ':',
      '',
      'id: 7',
      'retry: 1000',
      'event: error',
      'data: {"error":{"message":"boom"}}',
      '',
      'data:no-space',
      '',
      '',
    ].join('\n');
    expect(decode(text)).toEqual([
      { event: 'error', data: '{"error":{"message":"boom"}}' },
      { event: null, data: 'no-space' },
    ]);
  });

  it('joins several data lines of one event with a newline', () => {
    expect(decode('data: {"a":\ndata: 1}\n\n')).toEqual([{ event: null, data: '{"a":\n1}' }]);
  });

  it('skips an event with no data line', () => {
    expect(decode('event: ping\n\ndata: x\n\n')).toEqual([{ event: null, data: 'x' }]);
  });

  it('dispatches a last event that has no blank line after it at the end of the stream', () => {
    expect(decode('data: 1\n\ndata: 2')).toEqual([
      { event: null, data: '1' },
      { event: null, data: '2' },
    ]);
  });

  it('strips a byte-order mark at the start of the stream only', () => {
    const bom = String.fromCharCode(0xfeff);
    expect(decode(`${bom}data: 1\n\n`)).toEqual([{ event: null, data: '1' }]);
    expect(decode(`data: 1\n\n${bom}data: 2\n\n`)).toEqual([{ event: null, data: '1' }]);
  });

  it('refuses a line longer than its bound, even before the line ends', () => {
    const decoder = new SseDecoder(16);
    expect(decoder.push(encoder.encode('data: short\n\n'))).toEqual([
      { event: null, data: 'short' },
    ]);
    expect(() => decoder.push(encoder.encode(`data: ${'x'.repeat(40)}`))).toThrow(SseLimitError);
  });
});
