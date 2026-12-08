import { describe, expect, it } from 'vitest';
import {
  EndpointCapabilities,
  EndpointPrices,
  LlmEndpoint,
  UNKNOWN_CAPABILITIES,
} from '../src/index.ts';
import { expectRefused, expectValid } from './check.ts';

// What the probe settled for Claude Haiku 5.5 on the Messages wire (evals/wire fixtures of
// 2026-11-24): the model record gives the limits and effort levels; the recordings give the rest.
const haiku = {
  contextLength: 1_000_000,
  maxOutputTokens: 128_000,
  maxTokensField: 'max_tokens',
  supportsDeveloperRole: 'no',
  supportsUsageInStreaming: 'yes',
  thinkingFormat: 'thinking_blocks',
  outputTokensPerSecond: 140.5,
  supportsTools: 'yes',
  requiresToolResultName: 'no',
  supportsForcedToolChoice: 'yes',
  supportsParallelToolCalls: 'yes',
  supportsToolChoiceNone: 'yes',
  supportsJsonSchema: 'yes',
  supportsStrictMode: 'yes',
  supportsJsonObject: 'no',
  supportsReasoningOff: 'yes',
  reasoningOffSwitch: 'disabled',
  effortLevels: ['low', 'medium', 'high', 'xhigh', 'max'],
  cachedTokensSeen: 'yes',
};

// Haiku 5.5 list prices in USD nano-units per million tokens ($0.10 input, $0.50 output, $0.01
// cache read, $0.125 cache write), with a second card above 100K prompt tokens (S§5.7).
const prices = {
  currency: 'USD',
  standard: {
    inputNanosPerMTok: 100_000_000,
    outputNanosPerMTok: 500_000_000,
    cacheReadNanosPerMTok: 10_000_000,
    cacheWriteNanosPerMTok: 125_000_000,
  },
  longPrompt: {
    aboveInputTokens: 100_000,
    card: {
      inputNanosPerMTok: 200_000_000,
      outputNanosPerMTok: 750_000_000,
      cacheReadNanosPerMTok: 20_000_000,
      cacheWriteNanosPerMTok: 250_000_000,
    },
  },
};

describe('EndpointCapabilities (S§5.7 probe record)', () => {
  it('accepts a settled record and the all-unknown starting record', () => {
    expectValid(EndpointCapabilities, haiku);
    expectValid(EndpointCapabilities, UNKNOWN_CAPABILITIES);
  });

  it('starts with every flag unknown, never false', () => {
    const values: unknown[] = Object.values(UNKNOWN_CAPABILITIES);
    expect(values.filter((v) => v === 'no' || v === false)).toEqual([]);
    expect(values.every((v) => v === 'unknown' || v === null)).toBe(true);
  });

  it('refuses a boolean where a flag needs yes, no or unknown', () => {
    expectRefused(EndpointCapabilities, { ...haiku, supportsTools: true }, 'supportsTools');
    expectRefused(EndpointCapabilities, { ...haiku, supportsTools: false }, 'supportsTools');
    expectRefused(EndpointCapabilities, { ...haiku, cachedTokensSeen: null }, 'cachedTokensSeen');
  });

  it('keeps effort levels distinct and in ladder order', () => {
    expectRefused(EndpointCapabilities, { ...haiku, effortLevels: ['low', 'low'] }, 'effortLevels');
    expectRefused(
      EndpointCapabilities,
      { ...haiku, effortLevels: ['high', 'low'] },
      'effortLevels',
    );
    expectRefused(EndpointCapabilities, { ...haiku, effortLevels: ['off'] }, 'effortLevels.0');
    expectValid(EndpointCapabilities, { ...haiku, effortLevels: [] });
  });

  it('says how reasoning is switched off, consistently with whether it can be', () => {
    for (const [supportsReasoningOff, reasoningOffSwitch] of [
      ['yes', 'disabled'],
      ['yes', 'between_tools'],
      ['no', 'none'],
      ['unknown', 'unknown'],
    ]) {
      expectValid(EndpointCapabilities, { ...haiku, supportsReasoningOff, reasoningOffSwitch });
    }
    for (const [supportsReasoningOff, reasoningOffSwitch] of [
      ['yes', 'none'],
      ['yes', 'unknown'],
      ['no', 'disabled'],
      ['no', 'between_tools'],
      ['unknown', 'disabled'],
      ['unknown', 'none'],
    ]) {
      const record = { ...haiku, supportsReasoningOff, reasoningOffSwitch };
      expectRefused(EndpointCapabilities, record, 'reasoningOffSwitch');
    }
    expectRefused(
      EndpointCapabilities,
      { ...haiku, reasoningOffSwitch: 'off' },
      'reasoningOffSwitch',
    );
  });

  it('refuses unknown keys and non-positive limits', () => {
    expectRefused(EndpointCapabilities, { ...haiku, temperature: 'yes' }, '');
    expectRefused(EndpointCapabilities, { ...haiku, contextLength: 0 }, 'contextLength');
    expectRefused(
      EndpointCapabilities,
      { ...haiku, outputTokensPerSecond: 0 },
      'outputTokensPerSecond',
    );
  });
});

describe('EndpointPrices (S§4.4, S§5.7)', () => {
  it('accepts two rate cards and a single card', () => {
    expectValid(EndpointPrices, prices);
    expectValid(EndpointPrices, { ...prices, longPrompt: null });
  });

  it('allows a missing price as null, never a float or a negative', () => {
    const standard = { ...prices.standard, cacheWriteNanosPerMTok: null };
    expectValid(EndpointPrices, { ...prices, standard, longPrompt: null });
    expectRefused(
      EndpointPrices,
      { ...prices, standard: { ...prices.standard, inputNanosPerMTok: 0.1 } },
      'standard.inputNanosPerMTok',
    );
    expectRefused(
      EndpointPrices,
      { ...prices, standard: { ...prices.standard, outputNanosPerMTok: -1 } },
      'standard.outputNanosPerMTok',
    );
  });

  it('needs an explicit currency with minor units and a positive threshold', () => {
    const { currency: _, ...noCurrency } = prices;
    expectRefused(EndpointPrices, noCurrency, 'currency');
    expectRefused(EndpointPrices, { ...prices, currency: 'unknown' }, 'currency');
    const longPrompt = { ...prices.longPrompt, aboveInputTokens: 0 };
    expectRefused(EndpointPrices, { ...prices, longPrompt }, 'longPrompt.aboveInputTokens');
  });

  it('allows a currency with no price at all (the billing currency of a provider cost)', () => {
    const none = {
      inputNanosPerMTok: null,
      outputNanosPerMTok: null,
      cacheReadNanosPerMTok: null,
      cacheWriteNanosPerMTok: null,
    };
    expectValid(EndpointPrices, { currency: 'EUR', standard: none, longPrompt: null });
  });

  it('takes a second card only whole, and only beside a whole first card (migration 0010)', () => {
    for (const k of Object.keys(prices.longPrompt.card)) {
      const card = { ...prices.longPrompt.card, [k]: null };
      const longPrompt = { ...prices.longPrompt, card };
      expectRefused(EndpointPrices, { ...prices, longPrompt }, `longPrompt.card.${k}`);
      const standard = { ...prices.standard, [k]: null };
      expectRefused(EndpointPrices, { ...prices, standard }, 'longPrompt');
      expectValid(EndpointPrices, { ...prices, standard, longPrompt: null });
    }
  });
});

describe('LlmEndpoint (S§4.4, without its secret)', () => {
  const endpoint = {
    id: 3,
    name: 'Claude Haiku (judge)',
    wire: 'anthropic_messages',
    baseUrl: 'https://api.anthropic.com/v1',
    model: 'claude-haiku-5-5',
    role: 'judge',
    hasKey: true,
    createdAt: '2026-11-24T15:40:00.000Z',
    updatedAt: '2026-11-24T15:49:29.000Z',
    disabledAt: null,
    capabilities: haiku,
    capabilitiesProbedAt: '2026-11-24T15:49:29.000Z',
    prices,
    consecutiveFailures: 0,
    lastFailureAt: null,
    breakerOpenUntil: null,
  };
  const open = {
    consecutiveFailures: 3,
    lastFailureAt: '2026-11-24T16:00:00.000Z',
    breakerOpenUntil: '2026-11-24T16:05:00.000Z',
  };

  it('accepts an endpoint record', () => {
    expectValid(LlmEndpoint, endpoint);
    expectValid(LlmEndpoint, {
      ...endpoint,
      baseUrl: 'http://192.168.1.20:8080/v1',
      hasKey: false,
      capabilities: UNKNOWN_CAPABILITIES,
      capabilitiesProbedAt: null,
      prices: null,
      disabledAt: '2026-11-25T00:00:00.000Z',
    });
    expectValid(LlmEndpoint, { ...endpoint, ...open });
  });

  it('orders its times as the migration does', () => {
    const early = '2026-11-24T15:00:00.000Z';
    expectRefused(LlmEndpoint, { ...endpoint, updatedAt: early }, 'updatedAt');
    expectRefused(LlmEndpoint, { ...endpoint, disabledAt: early }, 'disabledAt');
    expectRefused(LlmEndpoint, { ...endpoint, name: '' }, 'name');
  });

  it('keeps the breaker state consistent (migration 0010)', () => {
    expectRefused(LlmEndpoint, { ...endpoint, consecutiveFailures: 1 }, 'lastFailureAt');
    expectRefused(LlmEndpoint, { ...endpoint, consecutiveFailures: -1 }, 'consecutiveFailures');
    expectRefused(
      LlmEndpoint,
      { ...endpoint, ...open, consecutiveFailures: 0 },
      'breakerOpenUntil',
    );
    expectRefused(
      LlmEndpoint,
      { ...endpoint, ...open, breakerOpenUntil: open.lastFailureAt },
      'breakerOpenUntil',
    );
  });

  it('has no field for the key itself', () => {
    expectRefused(LlmEndpoint, { ...endpoint, apiKey: 'sk-test' }, '');
    expectRefused(LlmEndpoint, { ...endpoint, auth: 'x' }, '');
  });

  it('takes an http(s) base URL without user-info, query or fragment', () => {
    for (const baseUrl of [
      'ftp://example.com/v1',
      'https://user:pw@example.com/v1',
      'https://example.com/v1?key=abc',
      'https://example.com/v1#x',
      'not a url',
    ]) {
      expectRefused(LlmEndpoint, { ...endpoint, baseUrl }, 'baseUrl');
    }
  });

  it('names its wire and role from the shared vocabularies', () => {
    expectRefused(LlmEndpoint, { ...endpoint, wire: 'anthropic' }, 'wire');
    expectRefused(LlmEndpoint, { ...endpoint, role: 'summary' }, 'role');
  });
});
