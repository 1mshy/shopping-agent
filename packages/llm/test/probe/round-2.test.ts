// PR 72's second review (rulings H2-H3, M1-M7, L1-L3), each as a scripted server. The reviewer's
// reproductions are carried in by their letters (A to G). A flag is `no` only on a differential: a
// 400 or 422 to the accepted baseline plus the one probed thing.
import type { EndpointCapabilities } from '@agentic-dasher/shared';
import { describe, expect, it } from 'vitest';
import {
  EndpointKey,
  PROBE_WORST_CASE,
  type ProbeOptions,
  type ProbeResult,
  prefillFromCatalogues,
  probeEndpoint,
  wireFailure,
} from '../../src/index.ts';
import { ProbeRun } from '../../src/probe/run.ts';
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

const cc = (route: (req: Seen) => Reply, over: Partial<ProbeOptions> = {}) => {
  const fetch = routed(route);
  return {
    fetch,
    result: probeEndpoint({
      wire: 'chat_completions',
      baseUrl: BASE,
      model: 'm',
      key: new EndpointKey(KEY),
      fetch,
      prefill: false,
      ...over,
    }),
  };
};

const msg = (route: (req: Seen) => Reply, over: Partial<ProbeOptions> = {}) => {
  const fetch = routed(route);
  return {
    fetch,
    result: probeEndpoint({
      wire: 'anthropic_messages',
      baseUrl: ANTHROPIC,
      model: MODEL,
      key: new EndpointKey(KEY),
      fetch,
      prefill: false,
      ...over,
    }),
  };
};

/** The server unless `override` answers. */
const over =
  (override: (req: Seen) => Reply | null, s: ChatServer = GOOD) =>
  (req: Seen) =>
    override(req) ?? chatServer(s)(req);
const overMessages = (override: (req: Seen) => Reply | null) => (req: Seen) =>
  override(req) ?? messagesRoute(req);

function ok(r: ProbeResult) {
  if (!r.ok) throw new Error(`the probe failed: ${r.reason} ${r.message}`);
  return r;
}

const post = (req: Seen) => req.method === 'POST';
const isCompletion = (req: Seen) => post(req) && req.path.endsWith('/chat/completions');
const ccError = (message: string, status = 400) =>
  json({ error: { message, type: 'invalid_request_error', param: null, code: null } }, status);
const messagesError = (message: string, status = 400, type = 'invalid_request_error') =>
  json({ type: 'error', error: { type, message } }, status);

/**
 * The flags that are `no`, other than the ones a wire fixes and the two read from a reply rather
 * than a refusal (a tool result taken without its name; no cached count on the repeated prefix).
 */
const noes = (caps: EndpointCapabilities, fixed: readonly string[] = []) =>
  Object.entries(caps)
    .filter(
      ([k, v]) =>
        v === 'no' &&
        !fixed.includes(k) &&
        k !== 'requiresToolResultName' &&
        k !== 'cachedTokensSeen',
    )
    .map(([k]) => k);
const MESSAGES_FIXED = ['supportsDeveloperRole', 'requiresToolResultName', 'supportsJsonObject'];

// ---- Scripted replies ----

const ccHead = { id: 'x', object: 'chat.completion.chunk', created: 1, model: 'm' };
const ccData = (v: unknown) => `data: ${JSON.stringify(v)}\n\n`;
const ccChunk = (delta: unknown, finish: string | null = null) =>
  ccData({ ...ccHead, choices: [{ index: 0, delta, finish_reason: finish }] });
const ccUsage = (out: number) =>
  ccData({
    ...ccHead,
    choices: [],
    usage: { prompt_tokens: 10, completion_tokens: out, total_tokens: 10 + out },
  });
const ccStream = (chunks: string[], delaysMs?: number[]): Reply => ({
  headers: { 'content-type': 'text/event-stream' },
  chunks: [...chunks, 'data: [DONE]\n\n'],
  ...(delaysMs === undefined ? {} : { delaysMs: [...delaysMs, 0] }),
});
const ccText = (text: string, finish = 'stop', out = 5) =>
  ccStream([ccChunk({ role: 'assistant', content: text }), ccChunk({}, finish), ccUsage(out)]);
const ccToolCall = (args: string, finish: string, out = 32) =>
  ccStream([
    ccChunk({ role: 'assistant', content: null }),
    ccChunk({
      tool_calls: [
        { index: 0, id: 'c1', type: 'function', function: { name: 'get_price', arguments: args } },
      ],
    }),
    ccChunk({}, finish),
    ccUsage(out),
  ]);

type Block = { text: string } | { tool: string };
const ev = (type: string, data: object) =>
  `event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`;
/** A Messages event stream: the blocks in order, the stop reason, the output count. */
function messagesStream(blocks: Block[], stop: string, out = 10): Reply {
  const chunks = [
    ev('message_start', {
      message: {
        id: 'msg_1',
        type: 'message',
        role: 'assistant',
        model: MODEL,
        content: [],
        stop_reason: null,
        usage: { input_tokens: 10, output_tokens: 1 },
      },
    }),
  ];
  for (const [index, b] of blocks.entries()) {
    if ('text' in b) {
      chunks.push(ev('content_block_start', { index, content_block: { type: 'text', text: '' } }));
      chunks.push(
        ev('content_block_delta', { index, delta: { type: 'text_delta', text: b.text } }),
      );
    } else {
      chunks.push(
        ev('content_block_start', {
          index,
          content_block: { type: 'tool_use', id: `toolu_${index}`, name: 'get_price', input: {} },
        }),
      );
      chunks.push(
        ev('content_block_delta', {
          index,
          delta: { type: 'input_json_delta', partial_json: b.tool },
        }),
      );
    }
    chunks.push(ev('content_block_stop', { index }));
  }
  chunks.push(ev('message_delta', { delta: { stop_reason: stop }, usage: { output_tokens: out } }));
  chunks.push(ev('message_stop', {}));
  return { headers: { 'content-type': 'text/event-stream' }, chunks };
}

const forcedCC = (req: Seen) => isCompletion(req) && req.body.tool_choice === 'required';
const noneCC = (req: Seen) => isCompletion(req) && req.body.tool_choice === 'none';
const schemaCC = (req: Seen) =>
  isCompletion(req) && req.body.response_format?.type === 'json_schema';
const strictCC = (req: Seen) =>
  isCompletion(req) &&
  (req.body.tools ?? []).some((t: { function: { strict?: boolean } }) => t.function.strict);
const forcedM = (req: Seen) => post(req) && req.body.tool_choice?.type === 'any';
const noneM = (req: Seen) => post(req) && req.body.tool_choice?.type === 'none';

describe('H2. a flag is no only on a differential', () => {
  it('A. a server that refuses stream_options gets streaming no and every other flag measured', async () => {
    const { result, fetch } = cc(
      over((req) =>
        isCompletion(req) && req.body.stream_options !== undefined
          ? ccError('Unrecognized request argument supplied: stream_options')
          : null,
      ),
    );
    const caps = ok(await result).capabilities;
    expect(caps).toMatchObject({
      maxTokensField: 'max_tokens',
      supportsUsageInStreaming: 'no',
      supportsDeveloperRole: 'yes',
      supportsTools: 'yes',
      supportsForcedToolChoice: 'yes',
      supportsToolChoiceNone: 'yes',
      supportsJsonSchema: 'yes',
      supportsStrictMode: 'yes',
      supportsJsonObject: 'yes',
    });
    expect(noes(caps)).toEqual(['supportsUsageInStreaming']);
    // Once refused, stream_options is in no later request.
    const posts = fetch.seen.filter(isCompletion);
    const refusedAt = posts.findIndex((s) => s.body.stream_options !== undefined);
    expect(posts.slice(refusedAt + 1).some((s) => s.body.stream_options !== undefined)).toBe(false);
  });

  it('E. the model record fails and every request with an effort is refused: nothing is no', async () => {
    const { result, fetch } = msg((req) => {
      if (req.method === 'GET') return messagesError('boom', 500, 'api_error');
      if (req.body?.output_config?.effort !== undefined)
        return messagesError('effort: not supported by this model');
      return messagesError('unreached', 500, 'api_error');
    });
    // No baseline: the probe has failed (round 3, M3), its steps returned with it.
    const r = await result;
    expect(r).toMatchObject({ ok: false, reason: 'unavailable' });
    const flags = Object.assign({}, ...r.steps.map((s) => s.flags)) as EndpointCapabilities;
    expect(noes(flags, ['supportsDeveloperRole'])).toEqual([]);
    // The baseline (no effort, the adapter's thinking field) was not accepted: nothing more sent.
    const posts = fetch.seen.filter(post);
    expect(posts).toHaveLength(1);
    expect(posts[0]?.body.output_config?.effort).toBeUndefined();
    expect(r.steps.slice(2).map((s) => s.status)).toEqual(Array(5).fill('skipped'));
  });

  it('E2. the record fails, the effort field is refused, the rest answers: effort is dropped', async () => {
    const { result, fetch } = msg(
      overMessages((req) =>
        req.method === 'GET'
          ? messagesError('boom', 500, 'api_error')
          : req.body.output_config?.effort !== undefined
            ? messagesError('effort: not supported by this model')
            : null,
      ),
    );
    const caps = ok(await result).capabilities;
    expect(noes(caps, MESSAGES_FIXED)).toEqual([]);
    expect(caps.effortLevels).toEqual([]);
    expect(caps.supportsTools).toBe('yes');
    expect(caps.supportsForcedToolChoice).toBe('yes');
    const posts = fetch.seen.filter(post);
    // The baseline, then the baseline plus the effort (refused), then never the effort again.
    expect(posts[0]?.body.output_config?.effort).toBeUndefined();
    expect(posts[1]?.body.output_config?.effort).toBe('low');
    expect(posts.slice(2).every((s) => s.body.output_config?.effort === undefined)).toBe(true);
  });

  it('a server that refuses only tools gets supportsTools no and the tool flags unknown', async () => {
    const { result } = cc(chatServer({ ...GOOD, refuse: ['tools'] }));
    const caps = ok(await result).capabilities;
    expect(caps).toMatchObject({
      supportsTools: 'no',
      supportsForcedToolChoice: 'unknown',
      supportsToolChoiceNone: 'unknown',
      supportsStrictMode: 'unknown',
      supportsParallelToolCalls: 'unknown',
      supportsJsonSchema: 'yes',
    });
    expect(noes(caps)).toEqual(['supportsTools']);
  });

  it('on the Messages wire too', async () => {
    const { result } = msg(
      overMessages((req) =>
        post(req) && req.body.tools !== undefined ? messagesError('tools: not supported') : null,
      ),
    );
    const caps = ok(await result).capabilities;
    expect(caps).toMatchObject({
      supportsTools: 'no',
      supportsForcedToolChoice: 'unknown',
      supportsToolChoiceNone: 'unknown',
      supportsStrictMode: 'unknown',
    });
    expect(noes(caps, MESSAGES_FIXED)).toEqual(['supportsTools']);
  });

  it('a 400 on a request that carries a field never accepted is unknown', async () => {
    // Step 3 (tools) fails with a 500, so tools were never accepted; the forced choice's 400 then
    // says nothing about tool_choice.
    const { result } = cc(
      over((req) =>
        isCompletion(req) && req.body.tools !== undefined && req.body.tool_choice === undefined
          ? ccError('upstream', 500)
          : forcedCC(req)
            ? ccError('tool_choice required is not supported')
            : null,
      ),
    );
    const caps = ok(await result).capabilities;
    expect(caps.supportsTools).toBe('unknown');
    expect(caps.supportsForcedToolChoice).toBe('unknown');
  });

  it('a 422 on a differential is no; any other status is unknown', async () => {
    const objectAnswered = (status: number) =>
      cc(
        over((req) =>
          isCompletion(req) && req.body.response_format?.type === 'json_object'
            ? ccError('json_object is not supported', status)
            : null,
        ),
      );
    expect(ok(await objectAnswered(422).result).capabilities.supportsJsonObject).toBe('no');
    expect(ok(await objectAnswered(413).result).capabilities.supportsJsonObject).toBe('unknown');
    expect(ok(await objectAnswered(404).result).capabilities.supportsJsonObject).toBe('unknown');
  });

  it('with no accepted baseline, steps 3 to 7 are not sent and nothing is no', async () => {
    const { result, fetch } = cc(
      over((req) => (isCompletion(req) ? ccError('everything is wrong') : null)),
    );
    // No baseline: the probe has failed (round 3, M3), its steps returned with it.
    const r = await result;
    expect(r).toMatchObject({ ok: false, reason: 'refused' });
    expect(r.steps.slice(2).map((s) => s.status)).toEqual(Array(5).fill('skipped'));
    expect(r.steps[2]?.note).toMatch(/baseline/);
    const flags = Object.assign({}, ...r.steps.map((s) => s.flags)) as EndpointCapabilities;
    expect(noes(flags)).toEqual([]);
    // max_tokens, then max_completion_tokens: the only two baselines there are.
    expect(fetch.seen.filter(isCompletion)).toHaveLength(2);
  });
});

describe('H3. only the chat request decides reachability and authentication', () => {
  it('D. /models answers 403 (a gateway without the route): the probe goes on', async () => {
    const { result } = cc(
      over((req) =>
        req.method === 'GET' && req.path === '/v1/models'
          ? json({ message: 'Missing Authentication Token' }, 403)
          : null,
      ),
    );
    const r = ok(await result);
    expect(r.capabilities.supportsTools).toBe('yes');
    expect(r.steps[0]?.exchanges[0]).toMatchObject({ status: 403, outcome: 'auth' });
  });

  it('D2. the model record answers 403: the probe goes on', async () => {
    const { result } = msg(
      overMessages((req) =>
        req.method === 'GET' ? messagesError('no models scope', 403, 'permission_error') : null,
      ),
    );
    const r = ok(await result);
    expect(r.capabilities.contextLength).toBeNull();
    expect(r.capabilities.supportsTools).toBe('yes');
  });

  it('a side door answered 401 leaves its figures unknown and the probe goes on', async () => {
    const { result } = cc(
      over((req) => (req.method === 'GET' ? ccError('Incorrect API key provided', 401) : null)),
    );
    const r = ok(await result);
    expect(r.capabilities.contextLength).toBeNull();
    expect(r.capabilities.supportsTools).toBe('yes');
  });

  it('a bad key ends the probe as unauthenticated after the chat request', async () => {
    for (const status of [401, 403]) {
      const { result, fetch } = cc(() => ccError('Incorrect API key provided', status));
      expect(await result).toMatchObject({ ok: false, reason: 'unauthenticated' });
      expect(fetch.seen.at(-1)?.path).toBe('/v1/chat/completions');
      expect(fetch.seen.filter(isCompletion)).toHaveLength(1);
    }
  });

  it('a chat request that cannot connect ends the probe as unreachable, side doors answered or not', async () => {
    const { result, fetch } = cc((req) =>
      isCompletion(req)
        ? { reject: new TypeError('fetch failed: connect ECONNREFUSED') }
        : json({ data: [] }),
    );
    expect(await result).toMatchObject({ ok: false, reason: 'unreachable' });
    expect(fetch.seen.filter(isCompletion)).toHaveLength(1);
  });
});

describe('M1. tool_choice none', () => {
  it('B. a tool call cut off at the cap is no', async () => {
    const { result } = cc(
      over((req) => (noneCC(req) ? ccToolCall('{"product": "Kindle Paper', 'length') : null)),
    );
    expect(ok(await result).capabilities.supportsToolChoiceNone).toBe('no');
  });

  it('a malformed call, or a stop reason that says tool use, is no', async () => {
    const { result } = cc(over((req) => (noneCC(req) ? ccToolCall('{bad', 'tool_calls') : null)));
    expect(ok(await result).capabilities.supportsToolChoiceNone).toBe('no');
    const m = msg(
      overMessages((req) =>
        noneM(req)
          ? messagesStream([{ text: 'Let me look.' }, { tool: '{"prod' }], 'max_tokens')
          : null,
      ),
    );
    expect(ok(await m.result).capabilities.supportsToolChoiceNone).toBe('no');
  });

  it('a reply cut off with no call in it is unknown; a whole text reply is yes', async () => {
    const cut = cc(over((req) => (noneCC(req) ? ccText('I cannot use the', 'length', 32) : null)));
    expect(ok(await cut.result).capabilities.supportsToolChoiceNone).toBe('unknown');
    const whole = cc(over((req) => (noneCC(req) ? ccText('Yes.') : null)));
    expect(ok(await whole.result).capabilities.supportsToolChoiceNone).toBe('yes');
  });

  it('asks a question answerable in a few words', async () => {
    const { result, fetch } = cc(chatServer(GOOD));
    ok(await result);
    const none = fetch.seen.find(noneCC);
    expect(lastUserText(none?.body)).toMatch(/yes or no/i);
  });
});

describe('M2. each check tells a field honoured from a field ignored', () => {
  it('json_schema: the prompt asks for no JSON and names no key; the schema requires one', async () => {
    const { result, fetch } = cc(chatServer(GOOD));
    expect(ok(await result).capabilities.supportsJsonSchema).toBe('yes');
    const sent = fetch.seen.find(schemaCC);
    const prompt = lastUserText(sent?.body);
    const keys: string[] = sent?.body.response_format.json_schema.schema.required;
    expect(prompt).not.toMatch(/json/i);
    expect(keys.length).toBeGreaterThan(0);
    for (const k of keys) expect(prompt.toLowerCase()).not.toContain(k.toLowerCase());
  });

  it('C. json_schema accepted and ignored (prose, another object, an extra key) is no', async () => {
    for (const text of [
      'The Kindle Paperwhite is an e-reader.',
      '{"brand":"Amazon","model":"Kindle Paperwhite"}',
    ]) {
      const { result } = cc(over((req) => (schemaCC(req) ? ccText(text) : null)));
      expect(ok(await result).capabilities.supportsJsonSchema).toBe('no');
    }
    // The schema's keys and one more.
    const { result } = cc(
      over((req) => {
        if (!schemaCC(req)) return null;
        const keys: string[] = req.body.response_format.json_schema.schema.required;
        return ccText(
          JSON.stringify({ ...Object.fromEntries(keys.map((k) => [k, 'x'])), more: 1 }),
        );
      }),
    );
    expect(ok(await result).capabilities.supportsJsonSchema).toBe('no');
  });

  it('strict: an enum held is yes, a value outside it is no, no call is unknown', async () => {
    const held = cc(chatServer(GOOD));
    expect(ok(await held.result).capabilities.supportsStrictMode).toBe('yes');
    const sent = held.fetch.seen.find(strictCC);
    expect(sent?.body.tools[0].function.parameters.properties.store.enum).toBeDefined();
    const ignored = cc(chatServer({ ...GOOD, enforcesStrict: false }));
    expect(ok(await ignored.result).capabilities.supportsStrictMode).toBe('no');
    const none = cc(over((req) => (strictCC(req) ? ccText('I cannot.') : null)));
    expect(ok(await none.result).capabilities.supportsStrictMode).toBe('unknown');
  });

  it('forced: the prompt does not invite the tool, so a call is evidence and text is no', async () => {
    const forced = cc(chatServer(GOOD));
    expect(ok(await forced.result).capabilities.supportsForcedToolChoice).toBe('yes');
    const prompt = lastUserText(forced.fetch.seen.find(forcedCC)?.body);
    expect(prompt).not.toMatch(/price|cost|tool|store|kindle/i);
    const ignored = cc(chatServer({ ...GOOD, ignoresToolChoice: true }));
    expect(ok(await ignored.result).capabilities.supportsForcedToolChoice).toBe('no');
  });
});

describe('M3 to M5. the prefill and the endpoint prices, by host', () => {
  const catalogue = () =>
    routed(() =>
      json({
        anthropic: { models: { [MODEL]: { limit: { context: 200000 }, cost: { input: 0.1 } } } },
      }),
    );

  it('M3. the Messages wire asks models.dev only for api.anthropic.com', async () => {
    const elsewhere = catalogue();
    ok(
      await msg(messagesRoute, {
        baseUrl: 'http://127.0.0.1:8080/v1',
        prefill: true,
        prefillFetch: elsewhere,
      }).result,
    );
    expect(elsewhere.seen).toEqual([]);
    const anthropic = catalogue();
    ok(await msg(messagesRoute, { prefill: true, prefillFetch: anthropic }).result);
    expect(anthropic.seen.map((s) => s.url)).toEqual(['https://models.dev/api.json']);
  });

  it('M4. Ollama without num_ctx: the context stays unknown, and the exchange says why', async () => {
    const { result } = cc(
      chatServer({
        model: 'llama3.1:8b',
        models: { object: 'list', data: [{ id: 'llama3.1:8b', object: 'model' }] },
        show: {
          parameters: 'stop "<|eot_id|>"',
          model_info: { 'general.architecture': 'llama', 'llama.context_length': 131072 },
        },
        reasoning: null,
      }),
      { model: 'llama3.1:8b', baseUrl: 'http://127.0.0.1:11434/v1', key: null },
    );
    const r = ok(await result);
    expect(r.capabilities.contextLength).toBeNull();
    const show = r.steps[0]?.exchanges.find((e) => e.asked.includes('/api/show'));
    expect(show?.seen.contextLength).toBeNull();
    expect(String(show?.seen.note)).toMatch(/num_ctx/);
  });

  it('M5. /models pricing is read on openrouter.ai only', async () => {
    const { result } = cc(
      chatServer({
        ...GOOD,
        models: {
          data: [
            { id: 'm', context_length: 32768, pricing: { prompt: '0.002', completion: '0.008' } },
          ],
        },
      }),
      { baseUrl: 'https://llm.example.net/v1' },
    );
    const r = ok(await result);
    expect(r.prices).toBeNull();
    expect(r.sources.prices).toBeNull();
    expect(r.capabilities.contextLength).toBe(32768);
  });
});

describe('M6. the forced choice on the Messages wire is asked as a real call is sent', () => {
  it('with adaptive thinking and the lowest effort the record lists, under a cap of 512', async () => {
    const { result, fetch } = msg(messagesRoute);
    expect(ok(await result).capabilities.supportsForcedToolChoice).toBe('yes');
    const forced = fetch.seen.find(forcedM);
    expect(forced?.body.thinking).toEqual({ type: 'adaptive' });
    expect(forced?.body.output_config?.effort).toBe('low');
    expect(forced?.body.max_tokens).toBe(512);
  });

  it('a reply cut before a complete call is unknown', async () => {
    const { result } = msg(
      overMessages((req) =>
        forcedM(req) ? messagesStream([{ tool: '{"product":"Kin' }], 'max_tokens') : null,
      ),
    );
    expect(ok(await result).capabilities.supportsForcedToolChoice).toBe('unknown');
  });

  it('a text reply to the forced choice is no', async () => {
    const { result } = msg(
      overMessages((req) =>
        forcedM(req) ? messagesStream([{ text: 'Hello!' }], 'end_turn') : null,
      ),
    );
    expect(ok(await result).capabilities.supportsForcedToolChoice).toBe('no');
  });
});

describe('parallel tool calls are asked in step 3', () => {
  it('two calls to the two-price question is yes, one leaves it unknown', async () => {
    const two = cc(chatServer(GOOD));
    expect(ok(await two.result).capabilities.supportsParallelToolCalls).toBe('yes');
    const step3 = two.fetch.seen.filter(
      (s) => isCompletion(s) && s.body.tools !== undefined && s.body.tool_choice === undefined,
    );
    expect(lastUserText(step3[0]?.body)).toMatch(/in parallel/);
    // The tool result goes back for every call the reply made.
    const back = step3.find((s) =>
      s.body.messages.some((m: { role: string }) => m.role === 'tool'),
    );
    expect(back?.body.messages.filter((m: { role: string }) => m.role === 'tool')).toHaveLength(2);
    // On the Messages recordings Haiku made one call to the auto question.
    expect(ok(await msg(messagesRoute).result).capabilities.supportsParallelToolCalls).toBe(
      'unknown',
    );
  });
});

describe('M7. what the suite missed', () => {
  it('retryable failures are never retried: the requests are exactly the steps', async () => {
    const { result, fetch } = cc(
      over((req) => {
        if (!isCompletion(req)) return null;
        if (req.body.tools !== undefined && req.body.tool_choice === undefined)
          return ccError('overloaded', 503);
        if (strictCC(req)) return json({ error: { message: 'slow down' } }, 429);
        if (lastUserText(req.body).includes('done')) return ccError('upstream', 500);
        return null;
      }),
    );
    ok(await result);
    // /models; max_tokens, + stream_options, developer; tools (503); forced, none; schema, strict
    // (429), object; effort none, low; cache, cache (500).
    expect(fetch.seen).toHaveLength(14);
    expect(fetch.seen.length).toBeLessThanOrEqual(PROBE_WORST_CASE.chat_completions.requests);
  });

  it('a catalogue past its bound is no prefill', async () => {
    const big = `{"anthropic":{"pad":"${'x'.repeat(33 * 1024 * 1024)}"}}`;
    const r = await prefillFromCatalogues(
      { wire: 'anthropic_messages', baseUrl: ANTHROPIC, model: MODEL },
      {
        fetch: routed(() => ({ headers: { 'content-type': 'application/json' }, chunks: [big] })),
        signal: new AbortController().signal,
      },
    );
    expect(r.prefill).toBeNull();
    expect(r.exchanges[0]?.outcome).toBe('invalid_response');
  });

  it('a json_schema reply cut at the cap is unknown', async () => {
    const { result } = cc(over((req) => (schemaCC(req) ? ccText('{"ans', 'length', 64) : null)));
    expect(ok(await result).capabilities.supportsJsonSchema).toBe('unknown');
  });

  it('a json_object reply cut at the cap is unknown', async () => {
    const { result } = cc(
      over((req) =>
        isCompletion(req) && req.body.response_format?.type === 'json_object'
          ? ccText('{"brand":"Ama', 'length', 64)
          : null,
      ),
    );
    expect(ok(await result).capabilities.supportsJsonObject).toBe('unknown');
  });

  it('a cache pair that failed is unknown', async () => {
    const { result } = cc(
      over((req) =>
        isCompletion(req) && lastUserText(req.body).includes('done') ? ccError('down', 500) : null,
      ),
    );
    expect(ok(await result).capabilities.cachedTokensSeen).toBe('unknown');
  });

  it('a forced choice that failed on the Messages wire is unknown', async () => {
    const { result } = msg(
      overMessages((req) => (forcedM(req) ? messagesError('down', 500, 'api_error') : null)),
    );
    expect(ok(await result).capabilities.supportsForcedToolChoice).toBe('unknown');
  });

  it('a developer message answered without the word asked for is unknown', async () => {
    const { result } = cc(
      over((req) =>
        isCompletion(req) && req.body.messages[0]?.role === 'developer' ? ccText('Hello.') : null,
      ),
    );
    expect(ok(await result).capabilities.supportsDeveloperRole).toBe('unknown');
  });

  it('parallel_tool_calls answered with a status other than 400 or 422 is not no', async () => {
    // 413 is a bad request too, but not a refusal of the field: nothing is concluded from it.
    const { result } = cc(
      over((req) =>
        forcedCC(req) && req.body.parallel_tool_calls !== undefined
          ? ccError('payload too large', 413)
          : null,
      ),
    );
    expect(ok(await result).capabilities.supportsParallelToolCalls).toBe('unknown');
  });

  it('parallel_tool_calls refused on a differential is no', async () => {
    const { result } = cc(chatServer({ ...GOOD, refuse: ['parallel_tool_calls'] }));
    expect(ok(await result).capabilities.supportsParallelToolCalls).toBe('no');
  });

  it('an exchange keeps no key, even from a transport that does not scrub', () => {
    const run = new ProbeRun(new EndpointKey(KEY), new AbortController().signal, Date.now() + 1000);
    run.startStep(1000);
    // Built without the key, so nothing scrubbed it.
    const failure = wireFailure('bad_request', {
      status: 400,
      message: `bad key ${KEY}`,
      providerErrorType: `type ${KEY}`,
    });
    run.note('POST /x', { ok: false, failure });
    const [exchange] = run.takeExchanges();
    expect(JSON.stringify(exchange)).not.toContain(KEY);
    expect(exchange?.message).toBe('bad key [REDACTED]');
  });
});

describe('L1. the rate needs two deltas at distinct times', () => {
  it('G. every token in one chunk, the end held back 300 ms: no rate', async () => {
    const one = ccStream(
      [
        ccChunk({ role: 'assistant', content: '1 2 3 4 5 6 7 8 ' }),
        ccChunk({}, 'length'),
        ccUsage(16),
      ],
      [0, 300, 0],
    );
    const { result } = cc(
      over((req) => (isCompletion(req) && lastUserText(req.body).startsWith('Count') ? one : null)),
    );
    expect(ok(await result).capabilities.outputTokensPerSecond).toBeNull();
  });

  it('on the Messages wire: one delta, then the end 300 ms later: no rate', async () => {
    const stream = messagesStream([{ text: '1 2 3 4 5 6 7 8 ' }], 'max_tokens', 16);
    const chunks = stream.chunks ?? [];
    const late: Reply = {
      ...stream,
      delaysMs: chunks.map((_, i) => (i === chunks.length - 2 ? 300 : 0)),
    };
    const { result } = msg(
      overMessages((req) =>
        post(req) && lastUserText(req.body).startsWith('Count') ? late : null,
      ),
    );
    expect(ok(await result).capabilities.outputTokensPerSecond).toBeNull();
  });
});

describe('L2. every price is bounded, and what the record cannot hold is noted', () => {
  it('a first-card price above USD 10,000 per million is unknown, and noted', async () => {
    const body = JSON.stringify({
      anthropic: {
        models: {
          [MODEL]: { cost: { input: 20000, output: 0.5, cache_read: 0.01, cache_write: 0.125 } },
        },
      },
    });
    const r = await prefillFromCatalogues(
      { wire: 'anthropic_messages', baseUrl: ANTHROPIC, model: MODEL },
      {
        fetch: routed(() => ({ headers: { 'content-type': 'application/json' }, chunks: [body] })),
        signal: new AbortController().signal,
      },
    );
    expect(r.prefill?.prices?.standard.inputNanosPerMTok).toBeNull();
    expect(r.prefill?.prices?.standard.outputNanosPerMTok).toBe(500_000_000);
    expect(String(r.exchanges[0]?.seen.priceNote)).toMatch(/10,000/);
  });

  it("OpenRouter's per-request fee and an absurd per-token price are noted", async () => {
    const { result } = cc(
      chatServer({
        ...GOOD,
        model: 'a/b',
        basePath: '/api/v1',
        models: {
          data: [
            {
              id: 'a/b',
              context_length: 32768,
              pricing: { prompt: '0.05', completion: '0.000002', request: '0.005' },
            },
          ],
        },
      }),
      { baseUrl: 'https://openrouter.ai/api/v1', model: 'a/b' },
    );
    const r = ok(await result);
    expect(r.prices?.standard.inputNanosPerMTok).toBeNull();
    expect(r.prices?.standard.outputNanosPerMTok).toBe(2_000_000_000);
    const note = String(r.steps[0]?.exchanges[0]?.seen.priceNote);
    expect(note).toMatch(/per-request fee/);
    expect(note).toMatch(/10,000/);
  });
});

describe('L3. the probe checks the base URL itself', () => {
  it('refuses user-info, a query or a fragment on both wires before any request', async () => {
    for (const [wire, baseUrl] of [
      ['anthropic_messages', 'https://u:p@api.anthropic.com/v1'],
      ['anthropic_messages', 'https://api.anthropic.com/v1?x=1'],
      ['chat_completions', 'http://127.0.0.1:8000/v1#f'],
      ['chat_completions', 'https://api.anthropic.com/v1'],
    ] as const) {
      const fetch = routed(() => json({}));
      const r = await probeEndpoint({
        wire,
        baseUrl,
        model: 'm',
        key: new EndpointKey(KEY),
        fetch,
        prefill: false,
      });
      expect(r).toMatchObject({ ok: false, reason: 'invalid_base_url' });
      expect(fetch.seen).toEqual([]);
    }
  });
});

describe('the worst case, per wire', () => {
  it('is pinned', () => {
    expect(PROBE_WORST_CASE.chat_completions.requests).toBe(20);
    expect(PROBE_WORST_CASE.chat_completions.outputTokens).toBe(1360);
    expect(PROBE_WORST_CASE.anthropic_messages.requests).toBe(12);
    expect(PROBE_WORST_CASE.anthropic_messages.outputTokens).toBe(1120);
  });
});
