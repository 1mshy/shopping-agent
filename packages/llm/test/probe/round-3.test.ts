// PR 72's third review (rulings H2, M1-M3 and the lows), each against a scripted server.
import { describe, expect, it } from 'vitest';
import {
  EndpointKey,
  type ProbeOptions,
  type ProbeResult,
  probeEndpoint,
} from '../../src/index.ts';
import {
  type ChatServer,
  chatServer,
  json,
  lastUserText,
  MODEL,
  messagesRoute,
  type Reply,
  routed,
  type Seen,
} from './helpers.ts';

const KEY = 'sk-test-0123456789abcdefghijklmnop';
const BASE = 'http://127.0.0.1:8000/v1';
const ANTHROPIC = 'https://api.anthropic.com/v1';
const GOOD: ChatServer = {
  model: 'm',
  models: { data: [{ id: 'm', max_model_len: 8192 }] },
  reasoning: null,
  enforcesStrict: true,
};

const probe = (
  wire: ProbeOptions['wire'],
  route: (req: Seen) => Reply,
  over: Partial<ProbeOptions> = {},
) => {
  const fetch = routed(route);
  const prefillFetch = routed(() => json({}));
  return {
    fetch,
    prefillFetch,
    result: probeEndpoint({
      wire,
      baseUrl: wire === 'chat_completions' ? BASE : ANTHROPIC,
      model: wire === 'chat_completions' ? 'm' : MODEL,
      key: new EndpointKey(KEY),
      fetch,
      prefill: false,
      prefillFetch,
      ...over,
    }),
  };
};
const over =
  (override: (req: Seen) => Reply | null, s: ChatServer = GOOD) =>
  (req: Seen) =>
    override(req) ?? chatServer(s)(req);

function ok(r: ProbeResult) {
  if (!r.ok) throw new Error(`the probe failed: ${r.reason} ${r.message}`);
  return r;
}

const isCompletion = (req: Seen) => req.method === 'POST' && req.path.endsWith('/chat/completions');
const ccError = (message: string, status = 400) =>
  json({ error: { message, type: 'invalid_request_error', param: null, code: null } }, status);
const ccHead = { id: 'x', object: 'chat.completion.chunk', created: 1, model: 'm' };
const ccData = (v: unknown) => `data: ${JSON.stringify(v)}\n\n`;
const ccText = (text: string, finish = 'stop', out = 5): Reply => ({
  headers: { 'content-type': 'text/event-stream' },
  chunks: [
    ccData({ ...ccHead, choices: [{ index: 0, delta: { role: 'assistant', content: text } }] }),
    ccData({ ...ccHead, choices: [{ index: 0, delta: {}, finish_reason: finish }] }),
    ccData({ ...ccHead, choices: [], usage: { prompt_tokens: 10, completion_tokens: out } }),
    'data: [DONE]\n\n',
  ],
});

const ev = (type: string, data: object) =>
  `event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`;
const messageStart = ev('message_start', {
  message: {
    id: 'msg_1',
    type: 'message',
    role: 'assistant',
    model: MODEL,
    content: [],
    stop_reason: null,
    usage: { input_tokens: 10, output_tokens: 1 },
  },
});

describe('H2. json_schema sent with strict is no differential', () => {
  const schemaStrict = (req: Seen) =>
    isCompletion(req) && req.body.response_format?.json_schema?.strict === true;
  const strictTool = (req: Seen) =>
    isCompletion(req) &&
    (req.body.tools ?? []).some((t: { function: { strict?: boolean } }) => t.function.strict);

  it('a server that refuses strict inside response_format only: json_schema is unknown', async () => {
    const { result } = probe(
      'chat_completions',
      over((req) => (schemaStrict(req) ? ccError("json_schema: 'strict' is not supported") : null)),
    );
    const caps = ok(await result).capabilities;
    expect(caps.supportsJsonSchema).toBe('unknown');
    expect(caps.supportsStrictMode).toBe('yes');
  });

  it('a server that refuses strict everywhere and takes plain json_schema: still unknown', async () => {
    const { result } = probe(
      'chat_completions',
      over((req) =>
        schemaStrict(req) || strictTool(req) ? ccError("'strict' is not supported") : null,
      ),
    );
    const caps = ok(await result).capabilities;
    expect(caps.supportsJsonSchema).toBe('unknown');
    expect(caps.supportsStrictMode).toBe('no');
  });
});

describe('M1. only a delta that carries text marks a token time', () => {
  /** Step 2's first count request answered by `chunks` (paced by `delaysMs`); the rest recorded. */
  const rateWith = async (chunks: string[], delaysMs: number[]) => {
    let n = 0;
    const { result } = probe('anthropic_messages', (req) =>
      req.method === 'POST' && lastUserText(req.body).startsWith('Count') && n++ === 0
        ? { headers: { 'content-type': 'text/event-stream' }, chunks, delaysMs }
        : messagesRoute(req),
    );
    return ok(await result).capabilities.outputTokensPerSecond;
  };
  const end = [
    ev('content_block_stop', { index: 0 }),
    ev('message_delta', { delta: { stop_reason: 'max_tokens' }, usage: { output_tokens: 16 } }),
    ev('message_stop', {}),
  ];

  it('16 tokens in one delta, then an empty text_delta 300 ms later: no rate', async () => {
    const tps = await rateWith(
      [
        messageStart,
        ev('content_block_start', { index: 0, content_block: { type: 'text', text: '' } }),
        ev('content_block_delta', {
          index: 0,
          delta: { type: 'text_delta', text: '1 2 3 4 5 6 7 8 ' },
        }),
        ev('content_block_delta', { index: 0, delta: { type: 'text_delta', text: '' } }),
        ...end,
      ],
      [0, 0, 0, 300, 0, 0, 0],
    );
    expect(tps).toBeNull();
  });

  it('a thinking_delta, then a signature_delta 400 ms later: no rate', async () => {
    const tps = await rateWith(
      [
        messageStart,
        ev('content_block_start', {
          index: 0,
          content_block: { type: 'thinking', thinking: '', signature: '' },
        }),
        ev('content_block_delta', { index: 0, delta: { type: 'thinking_delta', thinking: 'x' } }),
        ev('content_block_delta', { index: 0, delta: { type: 'signature_delta', signature: 'a' } }),
        ...end,
      ],
      [0, 0, 0, 400, 0, 0, 0],
    );
    expect(tps).toBeNull();
  });

  it('two text deltas 300 ms apart still give a rate', async () => {
    const tps = await rateWith(
      [
        messageStart,
        ev('content_block_start', { index: 0, content_block: { type: 'text', text: '' } }),
        ev('content_block_delta', { index: 0, delta: { type: 'text_delta', text: '1 2 3 4 ' } }),
        ev('content_block_delta', { index: 0, delta: { type: 'text_delta', text: '5 6 7 8 ' } }),
        ...end,
      ],
      [0, 0, 0, 300, 0, 0, 0],
    );
    expect(tps).not.toBeNull();
  });
});

describe('M2. one wire-neutral base URL check before any request', () => {
  const bad = [
    'https://api.anthropic.com/v1 ',
    ' https://api.anthropic.com/v1',
    'https://api.anthropic.com/v1\t',
    'https://api.anthropic.com/v1\\..\\x',
    'https://api.anthropic.com/v1/../../x',
    'https://api.anthropic.com/v1/./x',
    'https://api.anthropic.com/%2e%2e/v1',
    'https://api.anthropic.com//v1',
    'https://api.anthropic.com/a//v1',
    'ftp://api.anthropic.com/v1',
    'https://u@api.anthropic.com/v1',
    'https://api.anthropic.com/v1?',
    'https://api.anthropic.com/v1#',
    'not a url',
  ];

  it('refuses each bad form on both wires, sending nothing', async () => {
    for (const wire of ['anthropic_messages', 'chat_completions'] as const) {
      for (const baseUrl of bad) {
        const sent = baseUrl.replace('api.anthropic.com', 'llm.example.net');
        const { result, fetch, prefillFetch } = probe(wire, messagesRoute, {
          baseUrl: wire === 'chat_completions' ? sent : baseUrl,
          prefill: true,
        });
        expect(await result).toMatchObject({ ok: false, reason: 'invalid_base_url' });
        expect(fetch.seen).toEqual([]);
        expect(prefillFetch.seen).toEqual([]);
      }
    }
  });

  it('takes a trailing slash, a port and an upper-case host', async () => {
    for (const baseUrl of [
      'https://api.anthropic.com/v1/',
      'https://API.ANTHROPIC.COM/v1',
      'https://api.anthropic.com:443/v1',
    ]) {
      const { result } = probe('anthropic_messages', messagesRoute, { baseUrl });
      expect((await result).ok).toBe(true);
    }
  });
});

describe('M3. a probe with no accepted baseline has failed, and says why', () => {
  const everything = (reply: Reply) => () => reply;

  it('404 to the first chat request is not_found, steps and exchanges returned', async () => {
    for (const wire of ['chat_completions', 'anthropic_messages'] as const) {
      const { result } = probe(wire, everything(json({ error: { message: 'Not Found' } }, 404)));
      const r = await result;
      expect(r).toMatchObject({ ok: false, reason: 'not_found' });
      expect(r.steps).toHaveLength(7);
      expect(r.steps[1]?.exchanges[0]).toMatchObject({ status: 404, outcome: 'not_found' });
      expect(r.steps.slice(2).map((s) => s.status)).toEqual(Array(5).fill('skipped'));
    }
  });

  it('another 4xx is refused, with the status', async () => {
    for (const status of [400, 402, 413, 422]) {
      const { result } = probe('chat_completions', everything(ccError('no', status)));
      const r = await result;
      expect(r).toMatchObject({ ok: false, reason: 'refused' });
      if (!r.ok) expect(r.message).toContain(String(status));
    }
  });

  it('a 5xx, a 429 or a timeout is unavailable', async () => {
    for (const reply of [
      ccError('boom', 500),
      ccError('overloaded', 503),
      ccError('slow down', 429),
    ]) {
      const { result } = probe('chat_completions', everything(reply));
      expect(await result).toMatchObject({ ok: false, reason: 'unavailable' });
    }
    const { result } = probe(
      'chat_completions',
      over((req) => (isCompletion(req) ? { hang: true } : null)),
      {
        stepMs: 200,
      },
    );
    expect(await result).toMatchObject({ ok: false, reason: 'unavailable' });
  });

  it('the Messages wire too: the record failing, the baseline answered 500', async () => {
    const { result } = probe('anthropic_messages', () =>
      json({ type: 'error', error: { type: 'api_error', message: 'boom' } }, 500),
    );
    expect(await result).toMatchObject({ ok: false, reason: 'unavailable' });
  });

  it('a 401 or 403 is still unauthenticated', async () => {
    for (const status of [401, 403]) {
      const { result } = probe('chat_completions', everything(ccError('bad key', status)));
      expect(await result).toMatchObject({ ok: false, reason: 'unauthenticated' });
    }
  });
});

describe('lows', () => {
  it('json_schema: the right keys with values of the wrong type are not yes', async () => {
    const { result } = probe(
      'chat_completions',
      over((req) =>
        isCompletion(req) && req.body.response_format?.type === 'json_schema'
          ? ccText('{"summary":1,"qv_code":null}')
          : null,
      ),
    );
    expect(ok(await result).capabilities.supportsJsonSchema).toBe('no');
  });

  it('a forced choice answered with text cut at the cap is unknown', async () => {
    const { result } = probe(
      'chat_completions',
      over((req) =>
        isCompletion(req) && req.body.tool_choice === 'required'
          ? ccText('Hello! I am doing', 'length', 256)
          : null,
      ),
    );
    expect(ok(await result).capabilities.supportsForcedToolChoice).toBe('unknown');
  });

  it('the Messages prefill asks for api.anthropic.com exactly, a trailing dot allowed', async () => {
    const asked = async (baseUrl: string) => {
      const { result, prefillFetch } = probe('anthropic_messages', messagesRoute, {
        baseUrl,
        prefill: true,
      });
      await result;
      return prefillFetch.seen.length;
    };
    expect(await asked('https://xapi.anthropic.com/v1')).toBe(0);
    expect(await asked('https://api.anthropic.com./v1')).toBe(1);
  });

  it('/models prices are read for openrouter.ai exactly, a trailing dot allowed', async () => {
    const pricesAt = async (baseUrl: string) => {
      const server = chatServer({
        ...GOOD,
        basePath: '/api/v1',
        models: {
          data: [{ id: 'm', context_length: 1000, pricing: { prompt: '0.01', completion: '0' } }],
        },
      });
      const { result } = probe('chat_completions', server, { baseUrl });
      return ok(await result).prices;
    };
    expect(await pricesAt('https://openrouter.ai.evil.example/api/v1')).toBeNull();
    expect(await pricesAt('https://xopenrouter.ai/api/v1')).toBeNull();
    // Exactly USD 10,000 per million tokens is within the bound.
    const at = await pricesAt('https://OPENROUTER.AI./api/v1');
    expect(at?.standard.inputNanosPerMTok).toBe(10_000_000_000_000);
  });
});
