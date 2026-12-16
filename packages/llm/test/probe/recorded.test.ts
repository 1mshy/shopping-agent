// Recorded truth: the committed evals/wire recordings of Claude Haiku 5.5 served to the probe. The
// Messages recordings go through the Messages wire's probe; the recordings of Anthropic's
// OpenAI-compatibility endpoint go through the Chat Completions probe at a loopback address, as a
// scripted server's script (that host is refused as an endpoint, so it is never a supported route).
// Each request is answered by the recording of the question it asks; a request no recording holds
// gets a failed connection, and its flag must stay unknown.
import { type EndpointCapabilities, UNKNOWN_CAPABILITIES } from '@agentic-dasher/shared';
import { describe, expect, it } from 'vitest';
import {
  EndpointKey,
  type ProbeResult,
  probeEndpoint,
  requestRuleViolations,
} from '../../src/index.ts';
import { LONG_PREFIX } from '../../src/probe/common.ts';
import { compatRoute, json, lastUserText, MODEL, messagesRoute, routed } from './helpers.ts';

const KEY = 'test-key-not-a-real-key-0123456789';
const HAIKU_LEVELS = ['low', 'medium', 'high', 'xhigh', 'max'] as const;

function stepFlags(result: ProbeResult) {
  if (!result.ok) throw new Error(`the probe failed: ${result.reason} ${result.message}`);
  return result;
}

const anyRate = (v: number | null) => v === null || (Number.isFinite(v) && v > 0);

describe('the Messages recordings of Claude Haiku 5.5', () => {
  it('give the record they imply', async () => {
    const fetch = routed(messagesRoute);
    const r = stepFlags(
      await probeEndpoint({
        wire: 'anthropic_messages',
        baseUrl: 'https://api.anthropic.com/v1',
        model: MODEL,
        key: new EndpointKey(KEY),
        fetch,
        prefill: false,
      }),
    );
    const { outputTokensPerSecond, ...caps } = r.capabilities;
    expect(anyRate(outputTokensPerSecond)).toBe(true);
    expect(caps).toEqual({
      contextLength: 1_000_000,
      maxOutputTokens: 128_000,
      maxTokensField: 'max_tokens',
      supportsDeveloperRole: 'no',
      supportsUsageInStreaming: 'yes',
      thinkingFormat: 'thinking_blocks',
      supportsTools: 'yes',
      requiresToolResultName: 'no',
      supportsForcedToolChoice: 'yes',
      // Asked in step 3 with tool_choice auto, which Haiku answered with one call.
      supportsParallelToolCalls: 'unknown',
      supportsToolChoiceNone: 'yes',
      supportsJsonSchema: 'yes',
      // No recording holds a strict tool: the step's connection fails and the flag stays unknown.
      supportsStrictMode: 'unknown',
      supportsJsonObject: 'no',
      supportsReasoningOff: 'yes',
      reasoningOffSwitch: 'disabled',
      effortLevels: [...HAIKU_LEVELS],
      cachedTokensSeen: 'yes',
    } satisfies Omit<EndpointCapabilities, 'outputTokensPerSecond'>);
    // Structured outputs and the thinking types were stated by the model record: not probed again.
    expect(fetch.seen.some((s) => s.body?.output_config?.format !== undefined)).toBe(false);
    expect(
      fetch.seen.filter(
        (s) => s.body?.messages !== undefined && lastUserText(s.body).includes('391'),
      ),
    ).toEqual([]);
    // The cache step saw the recorded read of 3,628 tokens on the repeated prefix.
    const cache = r.steps[6]?.exchanges[1];
    expect(cache?.seen.cacheReadTokens).toBe(3628);
    expect(cache?.status).toBe(200);
    expect(r.spend.requests).toBe(fetch.seen.length);
    // The probe's prefix is the recorded one, byte for byte.
    const first = fetch.seen.find((s) => Array.isArray(s.body?.system));
    expect(first?.body.system[0].text).toBe(LONG_PREFIX);
    expect(first?.body.system[0].cache_control).toEqual({ type: 'ephemeral' });
    for (const s of fetch.seen)
      if (s.body !== null) expect(requestRuleViolations(s.body)).toEqual([]);
  });

  it('probe output_config.format and the off switch where the record states neither', async () => {
    // A synthetic model record with no capability tree; every other answer is a recording.
    const fetch = routed((req) =>
      req.method === 'GET'
        ? json({
            type: 'model',
            id: MODEL,
            display_name: 'Claude Haiku 5.5',
            max_input_tokens: 1_000_000,
            max_tokens: 128_000,
          })
        : messagesRoute(req),
    );
    const r = stepFlags(
      await probeEndpoint({
        wire: 'anthropic_messages',
        baseUrl: 'https://api.anthropic.com/v1',
        model: MODEL,
        key: new EndpointKey(KEY),
        fetch,
        prefill: false,
      }),
    );
    expect(r.capabilities).toMatchObject({
      // The recording answered the product-record schema, not the probe's: no recording holds it.
      supportsJsonSchema: 'unknown',
      reasoningOffSwitch: 'disabled',
      supportsReasoningOff: 'yes',
      effortLevels: null,
      thinkingFormat: 'unknown',
    });
    const format = fetch.seen.find((s) => s.body?.output_config?.format !== undefined);
    expect(format?.body.output_config.format.type).toBe('json_schema');
    const off = fetch.seen.find(
      (s) => s.body?.thinking?.type === 'disabled' && lastUserText(s.body).includes('391'),
    );
    expect(off?.body.output_config.effort).toBe('low');
  });
});

describe("the recordings of Anthropic's OpenAI-compatibility endpoint", () => {
  it('give the record they imply through the Chat Completions probe', async () => {
    const fetch = routed(compatRoute);
    const r = stepFlags(
      await probeEndpoint({
        wire: 'chat_completions',
        baseUrl: 'http://127.0.0.1:8/v1',
        model: MODEL,
        key: new EndpointKey(KEY),
        fetch,
        prefill: false,
      }),
    );
    const { outputTokensPerSecond, ...caps } = r.capabilities;
    expect(anyRate(outputTokensPerSecond)).toBe(true);
    expect(caps).toEqual({
      // GET /v1/models answered 400 (it wants anthropic-version) and no side door exists there.
      contextLength: null,
      maxOutputTokens: null,
      maxTokensField: 'max_tokens',
      supportsDeveloperRole: 'yes',
      supportsUsageInStreaming: 'yes',
      thinkingFormat: 'none',
      supportsTools: 'yes',
      requiresToolResultName: 'no',
      supportsForcedToolChoice: 'yes',
      supportsParallelToolCalls: 'unknown',
      supportsToolChoiceNone: 'yes',
      supportsJsonSchema: 'unknown',
      supportsStrictMode: 'unknown',
      // Refused with a 400: "response_format.type: Input should be 'json_schema'".
      supportsJsonObject: 'no',
      supportsReasoningOff: 'yes',
      reasoningOffSwitch: 'disabled',
      effortLevels: null,
      // No cached count on the repeated prefix: 3,645 then 3,644 prompt tokens.
      cachedTokensSeen: 'no',
    } satisfies Omit<EndpointCapabilities, 'outputTokensPerSecond'>);
    // No reasoning count: `low` billed 38 completion tokens for "No" and reported no reasoning.
    const low = r.steps[5]?.exchanges[1];
    expect(low?.seen).toMatchObject({ outputTokens: 38, reasoningTokens: null });
    const objectStep = r.steps[4]?.exchanges[2];
    expect(objectStep).toMatchObject({ status: 400, outcome: 'bad_request' });
    expect(objectStep?.message).toBe("response_format.type: Input should be 'json_schema'");
    expect(r.steps[6]?.exchanges[1]?.seen.cacheReadTokens).toBeNull();
    expect(r.steps[0]?.exchanges[0]).toMatchObject({ status: 400, asked: 'GET /models' });
  });

  it('refuses the host itself, sending nothing', async () => {
    const fetch = routed(compatRoute);
    const r = await probeEndpoint({
      wire: 'chat_completions',
      baseUrl: 'https://api.anthropic.com/v1',
      model: MODEL,
      key: new EndpointKey(KEY),
      fetch,
      prefill: false,
    });
    expect(r).toMatchObject({ ok: false, reason: 'invalid_base_url' });
    expect(fetch.seen).toEqual([]);
    expect(UNKNOWN_CAPABILITIES.supportsStrictMode).toBe('unknown');
  });
});
