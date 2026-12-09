// PR 68 review round 2: two regressions of round 1 and the gaps the second reviewer found, one
// block per finding. Every response here is synthetic, not recorded.
import type { ThinkingFormat } from '@agentic-dasher/shared';
import { describe, expect, it } from 'vitest';
import {
  ChatCompletionsAdapter,
  chatCompletionsBaseUrlProblem,
} from '../../src/chat-completions/index.ts';
import { buildRequest } from '../../src/chat-completions/request.ts';
import {
  EndpointKey,
  opaqueData,
  textOf,
  toolCallsOf,
  type WireEndpoint,
  type WireFailure,
  type WireReply,
  type WireRequest,
  type WireResult,
} from '../../src/index.ts';
import {
  chunk,
  DONE,
  endpoint,
  KEY_TEXT,
  request,
  type ScriptedFetch,
  type Step,
  scripted,
  textStream,
} from './scripted.ts';

async function run(
  step: Step | ScriptedFetch,
  options: { endpoint?: WireEndpoint; request?: Partial<WireRequest> } = {},
): Promise<WireResult> {
  const fetch = typeof step === 'function' ? step : scripted(step);
  return new ChatCompletionsAdapter({ fetch }).call(
    options.endpoint ?? endpoint(),
    request(options.request),
  );
}

function reply(result: WireResult): WireReply {
  if (!result.ok) throw new Error(`expected a reply, got ${JSON.stringify(result.failure)}`);
  return result.reply;
}

function failure(result: WireResult): WireFailure {
  if (result.ok) throw new Error(`expected a failure, got ${JSON.stringify(result.reply)}`);
  return result.failure;
}

const thoughts = (r: WireReply) =>
  r.content.flatMap((p) => (p.type === 'opaque' ? [opaqueData(p)] : []));

describe('1. tool-call deltas at an open index', () => {
  const tc = (t: Record<string, unknown>) => chunk({ tool_calls: [t] });
  const calls = async (pieces: string[]) =>
    toolCallsOf(reply(await run({ body: [...pieces, chunk({}, 'tool_calls'), DONE] })).content).map(
      (c) => [c.id, c.name, c.rawArguments],
    );

  it('keeps one call when a proxy invents a fresh id on a later fragment', async () => {
    expect(
      await calls([
        tc({ index: 0, id: 'call_1', function: { name: 'f', arguments: '{"x"' } }),
        tc({ index: 0, id: 'call_2', function: { arguments: ':1}' } }),
      ]),
    ).toEqual([['call_1', 'f', '{"x":1}']]);
  });

  it('splits two whole calls at index 0 with no ids', async () => {
    expect(
      await calls([
        tc({ index: 0, function: { name: 'f', arguments: '{"a":1}' } }),
        tc({ index: 0, function: { name: 'g', arguments: '{"b":2}' } }),
      ]),
    ).toEqual([
      [expect.stringMatching(/^call_/), 'f', '{"a":1}'],
      [expect.stringMatching(/^call_/), 'g', '{"b":2}'],
    ]);
  });

  it('reads the OpenAI shape: id and name first, then arguments alone', async () => {
    expect(
      await calls([
        tc({ index: 0, id: 'a', type: 'function', function: { name: 'f', arguments: '' } }),
        tc({ index: 0, function: { arguments: '{"q":' } }),
        tc({ index: 0, function: { arguments: '1}' } }),
        tc({ index: 1, id: 'b', type: 'function', function: { name: 'g', arguments: '' } }),
        tc({ index: 1, function: { arguments: '{}' } }),
      ]),
    ).toEqual([
      ['a', 'f', '{"q":1}'],
      ['b', 'g', '{}'],
    ]);
  });

  it('reads id and name repeated on every delta as one call', async () => {
    expect(
      await calls([
        tc({ index: 0, id: 'a', function: { name: 'get_price', arguments: '{"s"' } }),
        tc({ index: 0, id: 'a', function: { name: 'get_price', arguments: ':"A"' } }),
        tc({ index: 0, id: 'a', function: { name: 'get_price', arguments: '}' } }),
      ]),
    ).toEqual([['a', 'get_price', '{"s":"A"}']]);
  });

  it('splits every parallel call sent at index 0 with its own id and name', async () => {
    expect(
      await calls([
        tc({ index: 0, id: 'a', function: { name: 'f', arguments: '' } }),
        tc({ index: 0, id: 'b', function: { name: 'g', arguments: '' } }),
        tc({ index: 0, id: 'c', function: { name: 'h', arguments: '{}' } }),
      ]),
    ).toEqual([
      ['a', 'f', ''],
      ['b', 'g', ''],
      ['c', 'h', '{}'],
    ]);
  });

  it('still joins a name sent in pieces before any arguments', async () => {
    expect(
      await calls([
        tc({ index: 0, id: 'a', function: { name: 'get_' } }),
        tc({ index: 0, function: { name: 'price', arguments: '{}' } }),
      ]),
    ).toEqual([['a', 'get_price', '{}']]);
  });
});

describe('2. an empty or null finish_reason is no finish reason', () => {
  it('reads on past chunks whose finish_reason is ""', async () => {
    const r = reply(
      await run({
        body: [
          chunk({ role: 'assistant', content: 'Hel' }, ''),
          chunk({ content: 'lo' }, ''),
          chunk({}, 'stop'),
          DONE,
        ],
      }),
    );
    expect(textOf(r.content)).toBe('Hello');
    expect(r.stop).toEqual({ kind: 'end_turn' });
    expect(r.finishReasons).toEqual(['stop']);
  });

  it('fails a stream whose only finish_reason is "" as cut short', async () => {
    const f = failure(await run({ body: [chunk({ content: 'Hel' }, ''), DONE] }));
    expect(f.message).toMatch(/no finish reason/);
  });
});

describe('3. a reply with only the closing </think> tag', () => {
  const read = async (content: string, thinkingFormat: ThinkingFormat) =>
    reply(
      await run(
        { body: [chunk({ content }), chunk({}, 'stop'), DONE] },
        { endpoint: endpoint({ thinkingFormat }) },
      ),
    );

  it('under think_tags, reads everything up to the first </think> as reasoning', async () => {
    const r = await read('reasoning here\n</think>\n\nThe answer is 42', 'think_tags');
    expect(textOf(r.content)).toBe('The answer is 42');
    expect(thoughts(r)).toEqual([{ field: 'think_tags', text: 'reasoning here\n' }]);
  });

  it('ignores the case of the closing tag, and stops at the first one', async () => {
    const r = await read('r</THINK>a </think> b', 'think_tags');
    expect(textOf(r.content)).toBe('a </think> b');
  });

  it('under unknown and every other flag, leaves such a text exactly as sent', async () => {
    const sent = 'reasoning here\n</think>\n\nThe answer is 42';
    for (const format of ['unknown', 'none', 'reasoning', 'reasoning_content'] as const) {
      expect((await read(sent, format)).content).toEqual([{ type: 'text', text: sent }]);
    }
  });

  it('applies the leading-block rule first', async () => {
    const r = await read('<think>a</think>b</think>c', 'think_tags');
    expect(textOf(r.content)).toBe('b</think>c');
    expect(thoughts(r)).toEqual([{ field: 'think_tags', text: 'a' }]);
  });
});

describe('4. a tool-call id is never altered', () => {
  const withId = (id: string) => ({
    body: [
      chunk({ tool_calls: [{ index: 0, id, function: { name: 'f', arguments: '{}' } }] }),
      chunk({}, 'tool_calls'),
      DONE,
    ],
  });

  it('fails a reply whose tool-call id is longer than 200 characters, without the id', async () => {
    const id = `call_${'i'.repeat(300)}`;
    const f = failure(await run(withId(id)));
    expect(f.kind).toBe('invalid_response');
    expect(JSON.stringify(f)).not.toContain('iiiiiiiiii');
  });

  it('fails a reply whose tool-call id holds a run of the key, without the id', async () => {
    const f = failure(await run(withId(`call-${KEY_TEXT}`)));
    expect(f.kind).toBe('invalid_response');
    expect(JSON.stringify(f)).not.toContain(KEY_TEXT.slice(3, 11));
  });

  it('returns an id of exactly 200 characters as sent', async () => {
    const id = 'c'.repeat(200);
    const r = reply(await run(withId(id)));
    expect(toolCallsOf(r.content)[0]?.id).toBe(id);
  });
});

describe('5. a refusal sent as a content part', () => {
  it('is refusal text, with the same outcome as the refusal field', async () => {
    const r = reply(
      await run({
        body: [chunk({ content: [{ type: 'refusal', refusal: 'I cannot help' }] }, 'stop'), DONE],
      }),
    );
    expect(r.stop).toEqual({ kind: 'refusal', category: null, explanation: 'I cannot help' });
  });
});

describe('6. base URLs', () => {
  it('strips every trailing dot of the host before the Anthropic check', () => {
    for (const baseUrl of ['https://anthropic.com../v1', 'https://api.anthropic.com.../v1']) {
      expect(chatCompletionsBaseUrlProblem(baseUrl)).toMatch(/Anthropic Messages wire/);
    }
  });

  it('refuses whitespace, control characters and backslashes anywhere in the text', () => {
    for (const baseUrl of [
      'https://h/v1/ ',
      ' https://h/v1',
      'https://h/v1\t',
      'https://h/v1\\',
      'https://h/v\u0001',
    ]) {
      expect(chatCompletionsBaseUrlProblem(baseUrl)).not.toBeNull();
    }
  });

  it("joins /chat/completions onto the parsed URL's origin and path", async () => {
    const posted = async (baseUrl: string) => {
      const fetch = scripted({ body: textStream('hi') });
      reply(await run(fetch, { endpoint: endpoint({}, { baseUrl }) }));
      return fetch.seen[0]?.url;
    };
    expect(await posted('https://h.example/v1//')).toBe('https://h.example/v1/chat/completions');
    expect(await posted('https://h.example')).toBe('https://h.example/chat/completions');
    expect(await posted('https://H.EXAMPLE:443/v1/')).toBe('https://h.example/v1/chat/completions');
  });
});

describe('6b. the URL is built from the parsed base URL, never the raw text', () => {
  it('builds the same URL the check parsed, whatever the text', () => {
    const urlOf = (baseUrl: string) => {
      const built = buildRequest(endpoint({}, { baseUrl }), request());
      return built.ok ? built.url : null;
    };
    expect(urlOf('https://h.example/v1\\')).toBe('https://h.example/v1/chat/completions');
    expect(urlOf('https://h.example/v1/ ')).toBe('https://h.example/v1/chat/completions');
  });
});

describe('7. a whitespace-only reasoning part is not returned', () => {
  it('drops an empty think block, and a reasoning field that is only whitespace', async () => {
    const r = reply(
      await run({ body: [chunk({ content: '<think>\n\n</think>A' }, 'stop'), DONE] }),
    );
    expect(r.content).toEqual([{ type: 'text', text: 'A' }]);
    const field = reply(
      await run({
        body: [
          chunk({ reasoning: '\n', reasoning_content: ' ' }),
          chunk({ content: 'B' }, 'stop'),
          DONE,
        ],
      }),
    );
    expect(field.content).toEqual([{ type: 'text', text: 'B' }]);
  });
});

describe('keys stay out of tool-call ids that are fine', () => {
  it('accepts a key-shaped id from a different key', async () => {
    const ep = endpoint({}, { key: new EndpointKey('another-key-0123456789') });
    const r = reply(
      await run(
        {
          body: [
            chunk({ tool_calls: [{ index: 0, id: 'call_abc', function: { name: 'f' } }] }),
            chunk({}, 'tool_calls'),
            DONE,
          ],
        },
        { endpoint: ep },
      ),
    );
    expect(toolCallsOf(r.content)[0]?.id).toBe('call_abc');
  });
});
