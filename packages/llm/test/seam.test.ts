import { inspect } from 'node:util';
import { type EndpointCapabilities, UNKNOWN_CAPABILITIES } from '@agentic-dasher/shared';
import { describe, expect, it } from 'vitest';
import * as llm from '../src/index.ts';
import {
  type AssistantPart,
  EndpointKey,
  effectiveEffort,
  failureKindForErrorType,
  failureKindForResponse,
  failureKindForStatus,
  MAX_RETRY_AFTER_MS,
  madeNoConnection,
  opaqueData,
  opaquePart,
  parseRetryAfter,
  textOf,
  toolCall,
  toolCallsOf,
  type Usage,
  WIRE_FAILURE_KINDS,
  wireFailure,
} from '../src/index.ts';

describe('the seam', () => {
  it('exports nothing named for a provider', () => {
    const provider = /anthropic|claude|openai|openrouter|litellm|ollama|vllm|llama|gemini/i;
    expect(Object.keys(llm).filter((name) => provider.test(name))).toEqual([]);
  });

  it('keeps the test helpers out of the main entry', () => {
    expect(Object.keys(llm).filter((name) => /fake/i.test(name))).toEqual([]);
  });
});

describe('a request that made no connection', () => {
  it('is a network failure with no status, and nothing else', () => {
    for (const kind of WIRE_FAILURE_KINDS) {
      expect(madeNoConnection(kind, null), kind).toBe(kind === 'network');
      // An answer came, then the body was cut.
      expect(madeNoConnection(kind, 200), kind).toBe(false);
    }
  });
});

describe('tool calls', () => {
  it('parses an argument object and keeps the raw text', () => {
    const call = toolCall(
      'toolu_1',
      'get_price',
      '{"product":"Kindle Paperwhite","store":"Amazon"}',
    );
    expect(call).toEqual({
      type: 'tool_call',
      id: 'toolu_1',
      name: 'get_price',
      rawArguments: '{"product":"Kindle Paperwhite","store":"Amazon"}',
      argumentsParsed: true,
      arguments: { product: 'Kindle Paperwhite', store: 'Amazon' },
    });
  });

  it('reads empty arguments as an empty object', () => {
    expect(toolCall('c', 'finish', '').arguments).toEqual({});
    expect(toolCall('c', 'finish', '  ').argumentsParsed).toBe(true);
  });

  it('flags arguments that are not a JSON object', () => {
    for (const raw of ['{"product":', 'not json', '[]', 'null', '"x"', '42']) {
      const call = toolCall('c', 'get_price', raw);
      expect(call.argumentsParsed, raw).toBe(false);
      expect(call.arguments, raw).toBeNull();
      expect(call.rawArguments).toBe(raw);
    }
  });
});

// A thinking block as the Messages wire sends it (messages-thinking-summarized, signature cut).
const thinking = {
  type: 'thinking',
  thinking:
    "I'm checking whether 391 factors as 17 times 23, which it does, so 391 isn't prime.\n\n",
  signature: 'CAQSjwUKbm9ycGxhY2Vob2xkZXI=',
};

describe('content parts', () => {
  const content: AssistantPart[] = [
    opaquePart('anthropic_messages', 'claude-haiku-5-5', thinking),
    { type: 'text', text: 'Checking ' },
    toolCall('toolu_1', 'get_price', '{"store":"Amazon"}'),
    { type: 'text', text: 'both.' },
    toolCall('toolu_2', 'get_price', '{"store":"Best Buy"}'),
  ];

  it('reads text and tool calls by type, wherever they sit', () => {
    expect(textOf(content)).toBe('Checking both.');
    expect(toolCallsOf(content).map((c) => c.id)).toEqual(['toolu_1', 'toolu_2']);
  });

  it('round-trips an opaque part unchanged, with its wire and model, also through a record', () => {
    const part = opaquePart('anthropic_messages', 'claude-haiku-5-5', thinking);
    expect(JSON.stringify(opaqueData(part))).toBe(JSON.stringify(thinking));
    const stored = JSON.parse(JSON.stringify(part));
    expect(stored).toEqual({
      type: 'opaque',
      wire: 'anthropic_messages',
      model: 'claude-haiku-5-5',
      data: thinking,
    });
  });
});

describe('effectiveEffort', () => {
  const caps = (patch: Partial<EndpointCapabilities>): EndpointCapabilities => ({
    ...UNKNOWN_CAPABILITIES,
    ...patch,
  });
  // Claude Haiku 5.5's model record: low to max, thinking can be disabled.
  const haiku = caps({ effortLevels: ['low', 'medium', 'high', 'xhigh', 'max'] });
  const cannotSwitchOff = { supportsReasoningOff: 'no', reasoningOffSwitch: 'none' } as const;

  it('sends a listed level as asked', () => {
    expect(effectiveEffort('medium', haiku)).toBe('medium');
  });

  it('moves an unlisted level up to the next listed one, or the highest', () => {
    expect(effectiveEffort('minimal', haiku)).toBe('low');
    expect(effectiveEffort('xhigh', caps({ effortLevels: ['low', 'high'] }))).toBe('high');
  });

  it('keeps off where reasoning can be switched off, else uses the floor', () => {
    const switchable = { supportsReasoningOff: 'yes', reasoningOffSwitch: 'disabled' } as const;
    expect(effectiveEffort('off', { ...haiku, ...switchable })).toBe('off');
    expect(effectiveEffort('off', { ...haiku, ...cannotSwitchOff })).toBe('low');
  });

  it('sends the lowest neutral level for off when it cannot switch off and levels are unknown', () => {
    expect(effectiveEffort('off', caps(cannotSwitchOff))).toBe('minimal');
  });

  it('sends nothing only where the endpoint lists no levels at all', () => {
    expect(effectiveEffort('off', caps({ ...cannotSwitchOff, effortLevels: [] }))).toBeNull();
    expect(effectiveEffort('high', caps({ effortLevels: [] }))).toBeNull();
  });

  it('sends what was asked while the endpoint is unprobed', () => {
    expect(effectiveEffort('high', UNKNOWN_CAPABILITIES)).toBe('high');
    expect(effectiveEffort('off', UNKNOWN_CAPABILITIES)).toBe('off');
  });
});

describe('EndpointKey', () => {
  const secret = 'sk-test-0123456789abcdefABCDEF';
  const key = new EndpointKey(secret);

  it('never shows the key when printed, serialised or inspected', () => {
    expect(String(key)).toBe('[REDACTED]');
    expect(`${key}`).toBe('[REDACTED]');
    expect(JSON.stringify({ key })).toBe('{"key":"[REDACTED]"}');
    expect(inspect({ key })).not.toContain('0123456789');
    expect(key.reveal()).toBe(secret);
  });

  it('tells two keys apart with equals, which toEqual cannot', () => {
    const other = new EndpointKey('WRONG-key-000000');
    expect(key.equals(new EndpointKey(secret))).toBe(true);
    expect(key.equals(other)).toBe(false);
    // toEqual sees no own enumerable field, so it calls any two keys equal: use equals().
    expect(key).toEqual(other);
  });

  it('scrubs the key and any 8-character run of it from text', () => {
    expect(key.scrub(`Incorrect API key provided: ${secret}.`)).toBe(
      'Incorrect API key provided: [REDACTED].',
    );
    expect(key.scrub('key ending 89abcdefABCDEF')).toBe('key ending [REDACTED]');
    expect(key.scrub('no secret here, sk-...CDEF')).toBe('no secret here, sk-...CDEF');
  });

  it('scrubs a run of exactly 8 characters and keeps one of 7 beside it', () => {
    const eight = secret.slice(8, 16); // 01234567
    const seven = secret.slice(18, 25); // abcdefA
    expect(key.scrub(`${eight} ${seven}`)).toBe(`[REDACTED] ${seven}`);
    expect(key.scrub(`${seven}|${eight}`)).toBe(`${seven}|[REDACTED]`);
  });

  it('scrubs a key shorter than 8 characters only as a whole word', () => {
    const short = new EndpointKey('abc123');
    expect(short.scrub('key abc123 was refused')).toBe('key [REDACTED] was refused');
    expect(short.scrub('abc123')).toBe('[REDACTED]');
    expect(short.scrub('xabc123 abc1234 abc12')).toBe('xabc123 abc1234 abc12');
    expect(new EndpointKey('a').scrub('banana analysis')).toBe('banana analysis');
    expect(new EndpointKey('').scrub('hello')).toBe('hello');
  });
});

describe('wire failures', () => {
  it('fixes retry and circuit-breaker policy by kind', () => {
    const policy = Object.fromEntries(
      WIRE_FAILURE_KINDS.map((k) => {
        const f = wireFailure(k);
        return [k, [f.retryable, f.countsForBreaker]];
      }),
    );
    expect(policy).toEqual({
      rate_limited: [true, false],
      overloaded: [true, true],
      server_error: [true, true],
      auth: [false, true],
      bad_request: [false, false],
      not_found: [false, true],
      timeout: [false, true],
      aborted: [false, false],
      network: [true, true],
      invalid_response: [true, true],
      unsupported: [false, false],
    });
  });

  it('carries what the run step records', () => {
    // messages-error-unknown-model
    const f = wireFailure('not_found', {
      status: 404,
      providerErrorType: 'not_found_error',
      message: 'model: agentic-dasher-no-such-model',
      requestId: 'req_0123',
    });
    expect(f).toEqual({
      kind: 'not_found',
      retryable: false,
      countsForBreaker: true,
      status: 404,
      providerErrorType: 'not_found_error',
      providerErrorCode: null,
      message: 'model: agentic-dasher-no-such-model',
      requestId: 'req_0123',
      retryAfterMs: null,
      usage: null,
    });
  });

  it('carries an error code beside the type, as Chat Completions bodies do', () => {
    // anthropic-compat error-bad-credentials: {"code":"authentication_error", "type":"invalid_request_error"}
    const f = wireFailure('auth', {
      status: 401,
      providerErrorType: 'invalid_request_error',
      providerErrorCode: 'authentication_error',
    });
    expect([f.providerErrorType, f.providerErrorCode]).toEqual([
      'invalid_request_error',
      'authentication_error',
    ]);
  });

  it('carries the usage already billed when a call fails part way', () => {
    const partial: Usage = {
      'gen_ai.usage.input_tokens': 4200,
      'gen_ai.usage.cache_read.input_tokens': 0,
      'gen_ai.usage.cache_write.input_tokens': 0,
      'gen_ai.usage.output_tokens': null,
      'gen_ai.usage.reasoning.output_tokens': null,
    };
    expect(wireFailure('invalid_response', { usage: partial }).usage).toEqual(partial);
    expect(wireFailure('timeout').usage).toBeNull();
  });

  it('scrubs the key from the message, type, code and request id', () => {
    const secret = 'sk-test-0123456789abcdef';
    const key = new EndpointKey(secret);
    const f = wireFailure(
      'auth',
      {
        status: 401,
        message: `bad key ${secret}`,
        providerErrorType: secret,
        providerErrorCode: secret,
        requestId: `req_${secret}`,
      },
      key,
    );
    expect(f.message).toBe('bad key [REDACTED]');
    expect(f.providerErrorType).toBe('[REDACTED]');
    expect(f.providerErrorCode).toBe('[REDACTED]');
    expect(f.requestId).toBe('req_[REDACTED]');
  });

  it('maps HTTP statuses to kinds', () => {
    const kinds = [400, 401, 402, 403, 404, 408, 413, 422, 429, 500, 502, 503, 504, 529].map(
      (s) => [s, failureKindForStatus(s)],
    );
    expect(Object.fromEntries(kinds)).toEqual({
      400: 'bad_request',
      401: 'auth',
      402: 'auth',
      403: 'auth',
      404: 'not_found',
      408: 'server_error',
      413: 'bad_request',
      422: 'bad_request',
      429: 'rate_limited',
      500: 'server_error',
      502: 'server_error',
      503: 'overloaded',
      504: 'server_error',
      529: 'overloaded',
    });
  });

  it('maps a status below 400 to an invalid response, not a bad request', () => {
    for (const s of [0, 100, 200, 204, 301, 304, 399]) {
      expect(failureKindForStatus(s), String(s)).toBe('invalid_response');
    }
  });

  it('maps an error that arrives in a body or stream after a 200 by its type', () => {
    const kinds = Object.fromEntries(
      [
        'overloaded_error',
        'rate_limit_error',
        'api_error',
        'authentication_error',
        'permission_error',
        'not_found_error',
        'invalid_request_error',
        'something_new',
      ].map((t) => [t, failureKindForErrorType(t)]),
    );
    expect(kinds).toEqual({
      overloaded_error: 'overloaded',
      rate_limit_error: 'rate_limited',
      api_error: 'server_error',
      authentication_error: 'auth',
      permission_error: 'auth',
      not_found_error: 'not_found',
      invalid_request_error: 'bad_request',
      something_new: 'invalid_response',
    });
    expect(failureKindForErrorType(null)).toBe('invalid_response');
  });

  it('reads retry-after as seconds, decimal seconds rounded up, or an HTTP date', () => {
    const now = Date.parse('2026-11-24T15:49:23.000Z');
    expect(parseRetryAfter('30', now)).toBe(30_000);
    expect(parseRetryAfter(' 0 ', now)).toBe(0);
    expect(parseRetryAfter('1.5', now)).toBe(1500);
    expect(parseRetryAfter('0.0001', now)).toBe(1);
    expect(parseRetryAfter('3.0', now)).toBe(3000);
    expect(parseRetryAfter('Tue, 24 Nov 2026 15:49:33 GMT', now)).toBe(10_000);
    expect(parseRetryAfter('Tue, 24 Nov 2026 15:49:13 GMT', now)).toBe(0);
    // A wait past the safe integer range is clamped like any long one (below), not refused.
    for (const v of ['soon', '-1', '1e3', '1.', '.5']) {
      expect(parseRetryAfter(v, now), v).toBeNull();
    }
    expect(parseRetryAfter(null, now)).toBeNull();
  });
});

describe('review round 2: failure kinds from a response', () => {
  it('maps quota, key and context errors by type or code', () => {
    expect(failureKindForErrorType('insufficient_quota')).toBe('auth');
    expect(failureKindForErrorType('invalid_api_key')).toBe('auth');
    expect(failureKindForErrorType('context_length_exceeded')).toBe('bad_request');
  });

  it('lets the status decide, except a 429 whose type or code means the endpoint is unusable', () => {
    // OpenAI-compatible exhausted quota: 429, type and code insufficient_quota.
    expect(failureKindForResponse(429, 'insufficient_quota', 'insufficient_quota')).toBe('auth');
    expect(failureKindForResponse(429, 'requests', 'insufficient_quota')).toBe('auth');
    expect(failureKindForResponse(429, 'insufficient_quota', null)).toBe('auth');
    expect(failureKindForResponse(429, 'requests', 'rate_limit_exceeded')).toBe('rate_limited');
    expect(failureKindForResponse(429, null, null)).toBe('rate_limited');
    // The status decides otherwise, whatever the body says.
    expect(failureKindForResponse(401, 'invalid_request_error', 'authentication_error')).toBe(
      'auth',
    );
    expect(failureKindForResponse(400, 'invalid_request_error', 'context_length_exceeded')).toBe(
      'bad_request',
    );
    expect(failureKindForResponse(529, 'overloaded_error', null)).toBe('overloaded');
    expect(failureKindForResponse(500, 'insufficient_quota', null)).toBe('server_error');
  });

  it('reads an error inside a 2xx by its code, then its type', () => {
    expect(failureKindForResponse(200, 'overloaded_error', null)).toBe('overloaded');
    expect(failureKindForResponse(200, 'invalid_request_error', 'authentication_error')).toBe(
      'auth',
    );
    expect(failureKindForResponse(200, null, null)).toBe('invalid_response');
  });
});

describe('review round 2: retry-after dates', () => {
  const now = Date.parse('2026-12-07T12:00:00.000Z');

  function check(): void {
    // IMF-fixdate, RFC 850 and asctime, all 10 s after now, all read as GMT.
    expect(parseRetryAfter('Mon, 07 Dec 2026 12:00:10 GMT', now)).toBe(10_000);
    expect(parseRetryAfter('Monday, 07-Dec-26 12:00:10 GMT', now)).toBe(10_000);
    expect(parseRetryAfter('Mon Dec  7 12:00:10 2026', now)).toBe(10_000);
    // A two-digit asctime day; 10 days ahead is past the 24-hour clamp.
    expect(parseRetryAfter('Thu Dec 17 12:00:10 2026', now)).toBe(MAX_RETRY_AFTER_MS);
    for (const v of [
      'Mon, 2030',
      'Mon, garbage 12',
      'Mon, 07 Dec 2026 12:00:10 +0100',
      'Mon, 07 Dec 2026 12:00:10 GMT+1',
      'Mon, 7 Dec 2026 12:00:10 GMT',
      'Mon, 31 Feb 2026 12:00:10 GMT',
      'Mon, 07 Dec 2026 24:00:10 GMT',
      'Monday, 07-Dec-2026 12:00:10 GMT',
      'Mon Dec 7 12:00:10 2026',
      '2026-12-07T12:00:10Z',
    ]) {
      expect(parseRetryAfter(v, now), v).toBeNull();
    }
  }

  it('reads the three HTTP-date forms exactly and refuses anything else', () => {
    check();
  });

  it('does the same in a time zone that is not UTC', () => {
    const saved = process.env.TZ;
    process.env.TZ = 'Asia/Kolkata';
    try {
      expect(new Date(now).getTimezoneOffset()).toBe(-330);
      check();
    } finally {
      if (saved === undefined) delete process.env.TZ;
      else process.env.TZ = saved;
    }
  });

  it('reads a two-digit RFC 850 year as the nearest past or near-future century', () => {
    // 99 would be 2099, more than 50 years ahead of 2026: it is 1999, long past.
    expect(parseRetryAfter('Friday, 31-Dec-99 23:59:59 GMT', now)).toBe(0);
  });
});

describe('review round 2: short-key scrub', () => {
  it('catches an adjacent copy and a key whose edge is not alphanumeric', () => {
    expect(new EndpointKey('abc1234').scrub('abc1234abc1234')).toBe('[REDACTED]');
    expect(new EndpointKey('abc1234').scrub('k=abc1234abc1234;')).toBe('k=[REDACTED];');
    expect(new EndpointKey('-abc').scrub('x-abc')).toBe('x[REDACTED]');
    expect(new EndpointKey('abc-').scrub('abc-x')).toBe('[REDACTED]x');
    // Still not inside a longer word.
    expect(new EndpointKey('abc1234').scrub('xabc1234 abc12345')).toBe('xabc1234 abc12345');
    expect(new EndpointKey('-abc').scrub('x-abcd')).toBe('x-abcd');
  });
});

describe('scrub ignores case', () => {
  const secret = 'sk-test-0123456789abcdefABCDEF';
  const key = new EndpointKey(secret);
  const swapped = [...secret]
    .map((c) => (c === c.toUpperCase() ? c.toLowerCase() : c.toUpperCase()))
    .join('');

  it.each([
    ['upper-cased', secret.toUpperCase()],
    ['lower-cased', secret.toLowerCase()],
    ['mixed', swapped],
  ])('catches the key %s, whole and in any 8-character run', (_, echoed) => {
    expect(key.scrub(`invalid key: ${echoed}.`)).toBe('invalid key: [REDACTED].');
    expect(key.scrub(`ending ${echoed.slice(-14)}`)).toBe('ending [REDACTED]');
    // Fewer than 8 characters of it are still kept, in any case.
    expect(key.scrub(`masked sk-...${echoed.slice(-4)}`)).toBe(`masked sk-...${echoed.slice(-4)}`);
  });

  it('keeps the rest of the text as it was', () => {
    expect(key.scrub(`Bad Key ${secret.toUpperCase()} – Ünïcode İ stays`)).toBe(
      'Bad Key [REDACTED] – Ünïcode İ stays',
    );
  });
});

describe('a key shorter than 8 characters is scrubbed by exact case only', () => {
  it('so ordinary words that differ in case are kept', () => {
    expect(new EndpointKey('is').scrub('This IS what it is. Is it?')).toBe(
      'This IS what it [REDACTED]. Is it?',
    );
    expect(new EndpointKey('a').scrub('a cat, A dog')).toBe('[REDACTED] cat, A dog');
    const short = new EndpointKey('abc123');
    expect(short.scrub('key abc123 and ABC123')).toBe('key [REDACTED] and ABC123');
  });

  it('at the boundary: 7 characters by exact case, 8 in any case', () => {
    expect(new EndpointKey('abcd123').scrub('x ABCD123 abcd123')).toBe('x ABCD123 [REDACTED]');
    expect(new EndpointKey('abcd1234').scrub('x ABCD1234 abcd1234')).toBe(
      'x [REDACTED] [REDACTED]',
    );
  });
});

describe('scrub never splits a surrogate pair', () => {
  it('hides the whole character where a run of the key ends inside one', () => {
    // The run `abcdefg\ud83d` of the key matches the first half of 😁 (😁).
    const out = new EndpointKey('abcdefg😀hij').scrub('got abcdefg😁 ok');
    expect(out).toBe('got [REDACTED] ok');
    expect(out.isWellFormed()).toBe(true);
  });

  it('hides the whole character where a run of the key starts inside one', () => {
    // The run `\ude00abcdefg` of the key matches the second half of 🈀 (🈀).
    const out = new EndpointKey('xyz😀abcdefgh').scrub('got 🈀abcdefg ok');
    expect(out).toBe('got [REDACTED] ok');
    expect(out.isWellFormed()).toBe(true);
  });

  it('keeps an emoji next to a scrubbed key whole', () => {
    const secret = 'sk-test-0123456789abcdefABCDEF';
    expect(new EndpointKey(secret).scrub(`😀${secret}😀`)).toBe('😀[REDACTED]😀');
  });
});

describe('retry-after is clamped', () => {
  const now = Date.parse('2026-12-07T12:00:00.000Z');

  it('to 24 hours', () => {
    expect(MAX_RETRY_AFTER_MS).toBe(86_400_000);
    expect(parseRetryAfter('86399', now)).toBe(86_399_000);
    expect(parseRetryAfter('86400', now)).toBe(86_400_000);
    expect(parseRetryAfter('86400.001', now)).toBe(86_400_000);
    expect(parseRetryAfter('86401', now)).toBe(86_400_000);
    expect(parseRetryAfter('315360000', now)).toBe(86_400_000);
    expect(parseRetryAfter('99999999999999999999', now)).toBe(86_400_000);
  });

  it('for an HTTP date too', () => {
    expect(parseRetryAfter('Tue, 08 Dec 2026 12:00:00 GMT', now)).toBe(86_400_000);
    expect(parseRetryAfter('Tue, 08 Dec 2026 12:00:01 GMT', now)).toBe(86_400_000);
    expect(parseRetryAfter('Tue, 08 Dec 2026 11:59:59 GMT', now)).toBe(86_399_000);
    expect(parseRetryAfter('Fri, 07 Dec 2125 12:00:00 GMT', now)).toBe(86_400_000);
  });
});
