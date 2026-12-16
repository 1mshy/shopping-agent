// The probe's rules, each against a scripted server: flags are measured and a failed step leaves
// them unknown; the probe fails only when the endpoint cannot be reached or authenticated; the
// strict-tool step on the Messages wire; secrets and redirects; deadlines, the signal and the caps;
// the request rules of the Messages wire.
import { describe, expect, it } from 'vitest';
import {
  chatCompletionsBaseUrlProblem,
  EndpointKey,
  PROBE_CAPS,
  PROBE_WORST_CASE,
  type ProbeOptions,
  type ProbeResult,
  probeEndpoint,
  requestRuleViolations,
} from '../../src/index.ts';
import {
  type ChatServer,
  chatServer,
  json,
  lastUserText,
  MODEL,
  messagesRoute,
  noRecording,
  type Reply,
  recorded,
  routed,
  type Seen,
} from './helpers.ts';

const KEY = 'sk-test-0123456789abcdefghijklmnop';
const BASE = 'http://127.0.0.1:8000/v1';

const SERVER: ChatServer = {
  model: 'm',
  models: { data: [{ id: 'm', max_model_len: 8192 }] },
  reasoning: 'reasoning_content',
  offSwitch: 'honoured',
  cachedTokens: true,
};

/** The synthetic server, with `override` answering first where it returns a reply. */
function server(override: (req: Seen) => Reply | null = () => null, s: ChatServer = SERVER) {
  const base = chatServer(s);
  return routed((req) => override(req) ?? base(req));
}

const run = (fetch: ProbeOptions['fetch'], over: Partial<ProbeOptions> = {}) =>
  probeEndpoint({
    wire: 'chat_completions',
    baseUrl: BASE,
    model: 'm',
    key: new EndpointKey(KEY),
    fetch,
    prefill: false,
    ...over,
  });

function ok(r: ProbeResult) {
  if (!r.ok) throw new Error(`the probe failed: ${r.reason} ${r.message}`);
  return r;
}

const completion = (req: Seen) => req.method === 'POST' && req.path.endsWith('/chat/completions');

describe('flags are measured, never guessed', () => {
  it('a failed step leaves its flags unknown, records why, and the probe goes on', async () => {
    const fetch = server((req) =>
      completion(req) && req.body.tool_choice === 'required'
        ? json({ error: { message: 'upstream failed', type: 'server_error' } }, 500)
        : null,
    );
    const r = ok(await run(fetch));
    expect(r.capabilities).toMatchObject({
      supportsForcedToolChoice: 'unknown',
      supportsParallelToolCalls: 'unknown',
      supportsToolChoiceNone: 'yes',
      supportsJsonSchema: 'yes',
      cachedTokensSeen: 'yes',
    });
    const step4 = r.steps[3];
    expect(step4?.status).toBe('partial');
    expect(step4?.exchanges[0]).toMatchObject({
      asked: 'POST /chat/completions: tool_choice required, parallel_tool_calls true',
      status: 500,
      outcome: 'server_error',
      message: 'upstream failed',
    });
    expect(step4?.flags).toEqual({
      supportsForcedToolChoice: 'unknown',
      supportsParallelToolCalls: 'unknown',
      supportsToolChoiceNone: 'yes',
    });
  });

  it('a step that times out leaves its flags unknown and the next step still runs', async () => {
    const fetch = server((req) =>
      completion(req) && req.body.tools !== undefined && req.body.tool_choice === undefined
        ? { hang: true }
        : null,
    );
    const r = ok(await run(fetch, { stepMs: 150 }));
    expect(r.capabilities.supportsTools).toBe('unknown');
    expect(r.capabilities.requiresToolResultName).toBe('unknown');
    expect(r.steps[2]?.exchanges[0]?.outcome).toBe('timeout');
    expect(r.steps[2]?.status).toBe('failed');
    expect(r.capabilities.supportsForcedToolChoice).toBe('yes');
  });

  it('an unreadable answer leaves its flag unknown', async () => {
    const fetch = server((req) => {
      if (req.method === 'GET')
        return { headers: { 'content-type': 'application/json' }, chunks: ['{not json'] };
      if (completion(req) && req.body.response_format?.type === 'json_schema') {
        return { chunks: ['data: {"choices": [\n\n', 'data: [DONE]\n\n'] };
      }
      return null;
    });
    const r = ok(await run(fetch));
    expect(r.capabilities.supportsJsonSchema).toBe('unknown');
    expect(r.capabilities.contextLength).toBeNull();
    expect(r.steps[0]?.exchanges[0]?.outcome).toBe('invalid_response');
    expect(r.capabilities.supportsJsonObject).toBe('yes');
  });

  it('fails as a whole when the endpoint cannot be reached, and says so', async () => {
    const fetch = routed(() => ({ reject: new TypeError('fetch failed: connect ECONNREFUSED') }));
    const r = await run(fetch);
    expect(r).toMatchObject({ ok: false, reason: 'unreachable' });
    // Side doors do not decide (the three of step 1 are asked); nothing past the chat request is.
    expect(fetch.seen).toHaveLength(4);
    expect(fetch.seen.at(-1)?.path).toBe('/v1/chat/completions');
  });

  it('fails as a whole when the key is refused, and says so', async () => {
    // Every request, side doors included, is answered 401.
    const fetch = server(() =>
      json(
        {
          error: {
            message: 'Incorrect API key provided',
            type: 'invalid_request_error',
            code: 'invalid_api_key',
          },
        },
        401,
      ),
    );
    const r = await run(fetch);
    expect(r).toMatchObject({
      ok: false,
      reason: 'unauthenticated',
      message: 'Incorrect API key provided',
    });
    // The side doors' 401s do not decide; the chat request's does.
    expect(fetch.seen).toHaveLength(4);
    expect(fetch.seen.at(-1)?.path).toBe('/v1/chat/completions');
  });

  it('on the Messages wire: no key, and a refused key, end the probe as unauthenticated', async () => {
    const none = routed(messagesRoute);
    const missing = await probeEndpoint({
      wire: 'anthropic_messages',
      baseUrl: 'https://api.anthropic.com/v1',
      model: MODEL,
      key: null,
      fetch: none,
      prefill: false,
    });
    expect(missing).toMatchObject({
      ok: false,
      reason: 'unauthenticated',
      message: 'the endpoint has no key',
    });
    expect(none.seen).toEqual([]);
    const refusedKey = routed(() => recorded('anthropic', 'messages-error-bad-credentials'));
    const r = await probeEndpoint({
      wire: 'anthropic_messages',
      baseUrl: 'https://api.anthropic.com/v1',
      model: MODEL,
      key: new EndpointKey(KEY),
      fetch: refusedKey,
      prefill: false,
    });
    expect(r).toMatchObject({ ok: false, reason: 'unauthenticated', message: 'invalid x-api-key' });
  });

  it('keeps no key in anything it returns, even when the server echoes it', async () => {
    const fetch = server((req) =>
      completion(req) && req.body.response_format?.type === 'json_object'
        ? json({ error: { message: `bad request for key ${KEY}`, type: KEY } }, 400)
        : null,
    );
    const r = ok(await run(fetch));
    expect(JSON.stringify(r)).not.toContain(KEY);
    expect(JSON.stringify(r)).not.toContain(KEY.slice(4, 16));
    expect(r.steps[4]?.exchanges[2]?.message).toBe('bad request for key [REDACTED]');
    expect(r.capabilities.supportsJsonObject).toBe('no');
  });
});

describe('the strict-tool step on the Messages wire sets supportsStrictMode', () => {
  const probeWith = async (strict: Reply) => {
    const fetch = routed((req) =>
      req.body?.tools?.some((t: { strict?: boolean }) => t.strict === true)
        ? strict
        : messagesRoute(req),
    );
    const r = await probeEndpoint({
      wire: 'anthropic_messages',
      baseUrl: 'https://api.anthropic.com/v1',
      model: MODEL,
      key: new EndpointKey(KEY),
      fetch,
      prefill: false,
    });
    const sent = fetch.seen.find((s) =>
      s.body?.tools?.some((t: { strict?: boolean }) => t.strict === true),
    );
    return { caps: ok(r).capabilities, sent };
  };

  it('yes when a tool sent strict: true is answered with its call', async () => {
    const { caps, sent } = await probeWith(recorded('anthropic', 'messages-tool-auto'));
    expect(caps.supportsStrictMode).toBe('yes');
    expect(sent?.body.tools).toEqual([
      expect.objectContaining({ name: 'get_price', strict: true }),
    ]);
    // Forced, since the step before found a forced tool_choice accepted.
    expect(sent?.body.tool_choice).toEqual({ type: 'any' });
  });

  it('no when it is refused as a bad request', async () => {
    const refused = json(
      {
        type: 'error',
        error: {
          type: 'invalid_request_error',
          message: 'tools.0.strict: Extra inputs are not permitted',
        },
      },
      400,
    );
    expect((await probeWith(refused)).caps.supportsStrictMode).toBe('no');
  });

  it('unknown when the step fails otherwise', async () => {
    const failed = json(
      { type: 'error', error: { type: 'api_error', message: 'Internal server error' } },
      500,
    );
    expect((await probeWith(failed)).caps.supportsStrictMode).toBe('unknown');
    expect((await probeWith(noRecording('a strict tool'))).caps.supportsStrictMode).toBe('unknown');
  });
});

describe('secrets and redirects', () => {
  it('follows no redirect, side doors included, and sends nothing to the other origin', async () => {
    const fetch = server((req) =>
      new URL(req.url).hostname !== '127.0.0.1'
        ? json({ data: [] })
        : req.method === 'GET' || req.path === '/api/show' || req.body?.tool_choice === 'none'
          ? {
              status: 302,
              headers: { location: 'https://elsewhere.example/steal?token=x' },
              chunks: [],
            }
          : null,
    );
    const r = ok(await run(fetch));
    expect(fetch.seen.every((s) => new URL(s.url).origin === 'http://127.0.0.1:8000')).toBe(true);
    const doors = r.steps[0]?.exchanges ?? [];
    expect(doors.map((e) => e.outcome)).toEqual(['not_found', 'not_found', 'not_found']);
    expect(JSON.stringify(r)).not.toContain('elsewhere');
    expect(r.capabilities.supportsToolChoiceNone).toBe('unknown');
  });

  it('on the Messages wire refuses a redirected model record', async () => {
    const fetch = routed((req) =>
      new URL(req.url).hostname !== 'api.anthropic.com'
        ? json({ type: 'model', id: MODEL, max_input_tokens: 1 })
        : req.method === 'GET'
          ? {
              status: 307,
              headers: { location: 'https://elsewhere.example/v1/models/x' },
              chunks: [],
            }
          : messagesRoute(req),
    );
    const r = ok(
      await probeEndpoint({
        wire: 'anthropic_messages',
        baseUrl: 'https://api.anthropic.com/v1',
        model: MODEL,
        key: new EndpointKey(KEY),
        fetch,
        prefill: false,
      }),
    );
    expect(r.steps[0]?.exchanges[0]).toMatchObject({ outcome: 'not_found', status: 307 });
    expect(r.capabilities.contextLength).toBeNull();
    expect(fetch.seen.every((s) => new URL(s.url).origin === 'https://api.anthropic.com')).toBe(
      true,
    );
  });

  it('sends the key only to the endpoint origin, side doors on that origin included', async () => {
    const fetch = server(() => null, { ...SERVER, models: { data: [] } });
    ok(await run(fetch));
    expect(fetch.seen.map((s) => s.path)).toEqual(
      expect.arrayContaining(['/v1/models', '/props', '/api/show']),
    );
    for (const s of fetch.seen) {
      expect(new URL(s.url).origin).toBe('http://127.0.0.1:8000');
      expect(s.headers.authorization).toBe(`Bearer ${KEY}`);
    }
  });

  it('reads a bounded body: an oversized model list fails, and the side doors still answer', async () => {
    const big = `{"data": [${'"x",'.repeat(4.5 * 1024 * 1024)}"x"]}`;
    const fetch = server((req) =>
      req.method === 'GET' && req.path === '/v1/models'
        ? { headers: { 'content-type': 'application/json' }, chunks: [big] }
        : req.method === 'GET' && req.path === '/props'
          ? json({ default_generation_settings: { n_ctx: 4096 } })
          : null,
    );
    const r = ok(await run(fetch));
    expect(r.steps[0]?.exchanges[0]?.outcome).toBe('invalid_response');
    expect(r.capabilities.contextLength).toBe(4096);
  });

  it('reads a bounded model record on the Messages wire', async () => {
    const huge = JSON.stringify({ type: 'model', id: MODEL, padding: 'x'.repeat(5 * 1024 * 1024) });
    const fetch = routed((req) =>
      req.method === 'GET'
        ? { headers: { 'content-type': 'application/json' }, chunks: [huge] }
        : messagesRoute(req),
    );
    const r = ok(
      await probeEndpoint({
        wire: 'anthropic_messages',
        baseUrl: 'https://api.anthropic.com/v1',
        model: MODEL,
        key: new EndpointKey(KEY),
        fetch,
        prefill: false,
      }),
    );
    expect(r.steps[0]?.exchanges[0]?.outcome).toBe('invalid_response');
  });

  it('caps provider text on a code-point boundary and scrubs it', async () => {
    const text = `${'a'.repeat(299)}\u{1F600}${'b'.repeat(400)} ${KEY}`;
    const fetch = server((req) =>
      completion(req) && req.body.response_format?.type === 'json_object'
        ? json({ error: { message: text } }, 400)
        : null,
    );
    const r = ok(await run(fetch));
    const message = r.steps[4]?.exchanges[2]?.message ?? '';
    expect(message).toBe('a'.repeat(299));
    expect(message.isWellFormed()).toBe(true);
  });
});

describe('bounded', () => {
  it('ends at the overall deadline, the steps left skipped and their flags unknown', async () => {
    const fetch = server((req) => (completion(req) ? { hang: true } : null));
    const started = Date.now();
    // The chat request timed out, so no baseline was accepted: the probe has failed as
    // unavailable (round 3, M3), its steps returned with it.
    const r = await run(fetch, { deadlineMs: 400 });
    expect(Date.now() - started).toBeLessThan(2000);
    expect(r).toMatchObject({ ok: false, reason: 'unavailable' });
    expect(r.steps.at(-1)?.status).toBe('skipped');
    expect(r.steps[2]?.flags.supportsTools).toBeUndefined();
    expect(r.steps[0]?.flags.contextLength).toBe(8192);
  });

  it('honours the signal inside a step: no request after the cancel', async () => {
    const cancel = new AbortController();
    let at = -1;
    const fetch = server((req) => {
      if (completion(req) && req.body.tools !== undefined) {
        at = fetch.seen.length;
        setTimeout(() => cancel.abort(), 20);
        return { hang: true };
      }
      return null;
    });
    const r = await run(fetch, { signal: cancel.signal });
    expect(r).toMatchObject({ ok: false, reason: 'aborted' });
    expect(fetch.seen).toHaveLength(at);
  });

  it('caps every request, and a worst-case run stays within PROBE_WORST_CASE', async () => {
    // Every retry taken: the cap field, the tool-result name and parallel calls refused; no context
    // in /models, so both side doors are asked.
    const fetch = server(() => null, {
      ...SERVER,
      models: { data: [] },
      refuse: ['max_tokens', 'tool_result_without_name', 'parallel_tool_calls'],
    });
    const r = ok(await run(fetch));
    const caps = fetch.seen
      .filter(completion)
      .map((s) => s.body.max_tokens ?? s.body.max_completion_tokens);
    expect(caps.every((c) => typeof c === 'number' && c <= PROBE_CAPS.forced)).toBe(true);
    expect(fetch.seen).toHaveLength(PROBE_WORST_CASE.chat_completions.requests);
    expect(r.spend.requests).toBe(PROBE_WORST_CASE.chat_completions.requests);
    expect(caps.reduce((a, b) => a + b, 0)).toBe(PROBE_WORST_CASE.chat_completions.outputTokens);
    expect(r.capabilities.supportsParallelToolCalls).toBe('no');
  });

  it('on the Messages wire too, and no request carries a sampling parameter, prefill or budget', async () => {
    // A record that states nothing, and thinking `disabled` refused: every request is made.
    const fetch = routed((req) => {
      if (req.method === 'GET') return json({ type: 'model', id: MODEL });
      if (req.body.thinking?.type === 'disabled' && lastUserText(req.body).includes('391')) {
        return json(
          {
            type: 'error',
            error: {
              type: 'invalid_request_error',
              message: 'thinking.type: disabled is not supported',
            },
          },
          400,
        );
      }
      if (req.body.thinking?.type === 'between_tools')
        return recorded('anthropic', 'messages-thinking-disabled');
      return messagesRoute(req);
    });
    const r = ok(
      await probeEndpoint({
        wire: 'anthropic_messages',
        baseUrl: 'https://api.anthropic.com/v1',
        model: MODEL,
        key: new EndpointKey(KEY),
        fetch,
        prefill: false,
      }),
    );
    expect(r.capabilities.reasoningOffSwitch).toBe('between_tools');
    const bodies = fetch.seen.filter((s) => s.method === 'POST').map((s) => s.body);
    expect(fetch.seen).toHaveLength(PROBE_WORST_CASE.anthropic_messages.requests);
    expect(bodies.reduce((a, b) => a + b.max_tokens, 0)).toBe(
      PROBE_WORST_CASE.anthropic_messages.outputTokens,
    );
    for (const b of bodies) {
      expect(requestRuleViolations(b)).toEqual([]);
      for (const name of ['temperature', 'top_p', 'top_k']) expect(b).not.toHaveProperty(name);
      expect(b.thinking).not.toHaveProperty('budget_tokens');
      expect(b.messages.at(-1).role).toBe('user');
    }
  });

  it('refuses an anthropic.com base URL on the Chat Completions wire as the adapter does', async () => {
    const fetch = routed(() => json({}));
    const r = await run(fetch, { baseUrl: 'https://api.anthropic.com/v1' });
    expect(r).toMatchObject({
      ok: false,
      reason: 'invalid_base_url',
      message: chatCompletionsBaseUrlProblem('https://api.anthropic.com/v1'),
    });
    expect(fetch.seen).toEqual([]);
  });
});
