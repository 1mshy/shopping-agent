import { inspect } from 'node:util';
import { type EndpointCapabilities, UNKNOWN_CAPABILITIES } from '@agentic-dasher/shared';
import { describe, expect, it } from 'vitest';
import * as llm from '../src/index.ts';
import {
  type AssistantPart,
  EndpointKey,
  effectiveEffort,
  failureKindForStatus,
  opaqueData,
  opaquePart,
  parseRetryAfter,
  textOf,
  toolCall,
  toolCallsOf,
  WIRE_FAILURE_KINDS,
  wireFailure,
} from '../src/index.ts';

describe('the seam', () => {
  it('exports nothing named for a provider', () => {
    const provider = /anthropic|claude|openai|openrouter|litellm|ollama|vllm|llama|gemini/i;
    expect(Object.keys(llm).filter((name) => provider.test(name))).toEqual([]);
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
    opaquePart('anthropic_messages', thinking),
    { type: 'text', text: 'Checking ' },
    toolCall('toolu_1', 'get_price', '{"store":"Amazon"}'),
    { type: 'text', text: 'both.' },
    toolCall('toolu_2', 'get_price', '{"store":"Best Buy"}'),
  ];

  it('reads text and tool calls by type, wherever they sit', () => {
    expect(textOf(content)).toBe('Checking both.');
    expect(toolCallsOf(content).map((c) => c.id)).toEqual(['toolu_1', 'toolu_2']);
  });

  it('round-trips an opaque part unchanged, also through a run record', () => {
    const part = opaquePart('anthropic_messages', thinking);
    expect(JSON.stringify(opaqueData(part))).toBe(JSON.stringify(thinking));
    const stored = JSON.parse(JSON.stringify(part));
    expect(stored).toEqual({ type: 'opaque', wire: 'anthropic_messages', data: thinking });
  });
});

describe('effectiveEffort', () => {
  const caps = (patch: Partial<EndpointCapabilities>): EndpointCapabilities => ({
    ...UNKNOWN_CAPABILITIES,
    ...patch,
  });
  // Claude Haiku 5.5's model record: low to max, thinking can be disabled.
  const haiku = caps({ effortLevels: ['low', 'medium', 'high', 'xhigh', 'max'] });

  it('sends a listed level as asked', () => {
    expect(effectiveEffort('medium', haiku)).toBe('medium');
  });

  it('moves an unlisted level up to the next listed one, or the highest', () => {
    expect(effectiveEffort('minimal', haiku)).toBe('low');
    expect(effectiveEffort('xhigh', caps({ effortLevels: ['low', 'high'] }))).toBe('high');
  });

  it('keeps off where reasoning can be switched off, else uses the floor', () => {
    expect(effectiveEffort('off', { ...haiku, supportsReasoningOff: 'yes' })).toBe('off');
    expect(effectiveEffort('off', { ...haiku, supportsReasoningOff: 'no' })).toBe('low');
    expect(effectiveEffort('off', caps({ supportsReasoningOff: 'no' }))).toBeNull();
  });

  it('sends what was asked while the endpoint is unprobed, and nothing where it has no levels', () => {
    expect(effectiveEffort('high', UNKNOWN_CAPABILITIES)).toBe('high');
    expect(effectiveEffort('off', UNKNOWN_CAPABILITIES)).toBe('off');
    expect(effectiveEffort('high', caps({ effortLevels: [] }))).toBeNull();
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

  it('scrubs the key and any 8-character run of it from text', () => {
    expect(key.scrub(`Incorrect API key provided: ${secret}.`)).toBe(
      'Incorrect API key provided: [REDACTED].',
    );
    expect(key.scrub('key ending 89abcdefABCDEF')).toBe('key ending [REDACTED]');
    expect(key.scrub('no secret here, sk-...CDEF')).toBe('no secret here, sk-...CDEF');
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
      rate_limited: [true, true],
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
      message: 'model: agentic-dasher-no-such-model',
      requestId: 'req_0123',
      retryAfterMs: null,
    });
  });

  it('scrubs the key from a provider message that echoes it', () => {
    const key = new EndpointKey('sk-test-0123456789abcdef');
    const f = wireFailure(
      'auth',
      { status: 401, message: 'bad key sk-test-0123456789abcdef' },
      key,
    );
    expect(f.message).toBe('bad key [REDACTED]');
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

  it('reads retry-after as seconds or an HTTP date', () => {
    const now = Date.parse('2026-11-24T15:49:23.000Z');
    expect(parseRetryAfter('30', now)).toBe(30_000);
    expect(parseRetryAfter(' 0 ', now)).toBe(0);
    expect(parseRetryAfter('Tue, 24 Nov 2026 15:49:33 GMT', now)).toBe(10_000);
    expect(parseRetryAfter('Tue, 24 Nov 2026 15:49:13 GMT', now)).toBe(0);
    expect(parseRetryAfter('soon', now)).toBeNull();
    expect(parseRetryAfter(null, now)).toBeNull();
  });
});
