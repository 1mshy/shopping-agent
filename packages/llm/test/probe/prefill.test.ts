// The prefill of context sizes and prices from public model lists (owner decision 6): off by a
// parameter, a 5 s limit, no key, no prefill on any failure, the endpoint's own figure first, a
// prefilled figure marked, and prices converted exactly into the ledger's nano-units. The model
// lists below are synthetic, in the shapes models.dev's api.json and OpenRouter's /api/v1/models
// publish.
import { describe, expect, it } from 'vitest';
import {
  EndpointKey,
  nanosPerMillionTokens,
  type ProbeOptions,
  type ProbeResult,
  probeEndpoint,
} from '../../src/index.ts';
import {
  chatServer,
  json,
  MODEL,
  messagesRoute,
  type Reply,
  routed,
  type Seen,
} from './helpers.ts';

const KEY = 'sk-ant-test-0123456789abcdefghijklmnop';

/** models.dev's api.json, its numbers written as the catalogue writes them. */
const MODELS_DEV = `{
  "anthropic": { "id": "anthropic", "models": {
    "${MODEL}": { "id": "${MODEL}", "limit": { "context": 200000, "output": 64000 },
      "cost": { "input": 0.067, "output": 0.50, "cache_read": 0.01, "cache_write": 0.125,
        "context_over_100k": { "input": 0.2, "output": 1.0, "cache_read": 0.02, "cache_write": 0.25 } } } } },
  "openai": { "id": "openai", "models": {} }
}`;

const catalogue = (
  route: (req: Seen) => Reply = () => ({
    headers: { 'content-type': 'application/json' },
    chunks: [MODELS_DEV],
  }),
) => routed(route);

function ok(r: ProbeResult) {
  if (!r.ok) throw new Error(`the probe failed: ${r.reason} ${r.message}`);
  return r;
}

/** The Messages probe over the recordings, the model record replaced where `record` is given. */
const messagesProbe = (
  prefillFetch: ProbeOptions['prefillFetch'],
  over: Partial<ProbeOptions> = {},
  record?: unknown,
) =>
  probeEndpoint({
    wire: 'anthropic_messages',
    baseUrl: 'https://api.anthropic.com/v1',
    model: MODEL,
    key: new EndpointKey(KEY),
    fetch: routed((req) =>
      req.method === 'GET' && record !== undefined ? json(record) : messagesRoute(req),
    ),
    ...(prefillFetch === undefined ? {} : { prefillFetch }),
    ...over,
  });

describe('the prefill', () => {
  it('is off by a parameter: nothing is asked', async () => {
    const prefill = catalogue();
    const r = ok(await messagesProbe(prefill, { prefill: false }, { type: 'model', id: MODEL }));
    expect(prefill.seen).toEqual([]);
    expect(r.prices).toBeNull();
    expect(r.spend.prefillRequests).toBe(0);
  });

  it('is on by default, fills what the endpoint did not report, marks it, and sends no key', async () => {
    const prefill = catalogue();
    const r = ok(await messagesProbe(prefill, {}, { type: 'model', id: MODEL }));
    expect(prefill.seen).toHaveLength(1);
    const asked = prefill.seen[0];
    expect(asked?.url).toBe('https://models.dev/api.json');
    expect(asked?.headers.authorization).toBeUndefined();
    expect(asked?.headers['x-api-key']).toBeUndefined();
    expect(JSON.stringify(asked)).not.toContain(KEY.slice(0, 12));
    expect(r.capabilities.contextLength).toBe(200_000);
    expect(r.capabilities.maxOutputTokens).toBe(64_000);
    expect(r.sources).toEqual({
      contextLength: 'models.dev',
      maxOutputTokens: 'models.dev',
      prices: 'models.dev',
    });
    expect(r.prefill[0]).toMatchObject({ outcome: 'reply', status: 200, seen: { found: true } });
    expect(r.spend.prefillRequests).toBe(1);
  });

  it('never wins over what the endpoint reports', async () => {
    const r = ok(await messagesProbe(catalogue()));
    expect(r.capabilities.contextLength).toBe(1_000_000);
    expect(r.capabilities.maxOutputTokens).toBe(128_000);
    expect(r.sources.contextLength).toBe('endpoint');
    // The Models API states no price, so the price is the prefill's, and says so.
    expect(r.sources.prices).toBe('models.dev');
  });

  it('converts prices exactly into nano-units per million tokens, second card included', async () => {
    const r = ok(await messagesProbe(catalogue()));
    expect(r.prices).toEqual({
      currency: 'USD',
      standard: {
        // 0.067 through a double and Math.ceil would be 67,000,001.
        inputNanosPerMTok: 67_000_000,
        outputNanosPerMTok: 500_000_000,
        cacheReadNanosPerMTok: 10_000_000,
        cacheWriteNanosPerMTok: 125_000_000,
      },
      longPrompt: {
        aboveInputTokens: 100_000,
        card: {
          inputNanosPerMTok: 200_000_000,
          outputNanosPerMTok: 1_000_000_000,
          cacheReadNanosPerMTok: 20_000_000,
          cacheWriteNanosPerMTok: 250_000_000,
        },
      },
    });
    expect(Math.ceil(Number('0.067') * 1e9)).not.toBe(67_000_000);
  });

  it('reads per-token decimal strings exactly', () => {
    expect(nanosPerMillionTokens('0.10', 'million')).toBe(100_000_000);
    expect(nanosPerMillionTokens('0.0000001', 'token')).toBe(100_000_000);
    expect(nanosPerMillionTokens('1e-7', 'token')).toBe(100_000_000);
    expect(nanosPerMillionTokens('0.0000000005', 'token')).toBe(500_000);
    expect(Math.ceil(Number('0.0000000005') * 1e15)).not.toBe(500_000);
    expect(nanosPerMillionTokens('1.0000000001', 'million')).toBe(1_000_000_001);
    expect(nanosPerMillionTokens('0', 'token')).toBe(0);
    expect(nanosPerMillionTokens('-1', 'token')).toBeNull();
    expect(nanosPerMillionTokens('free', 'token')).toBeNull();
  });

  it('gives up at its limit, and a failure means no prefill', async () => {
    const hang = catalogue(() => ({ hang: true }));
    const started = Date.now();
    const r = ok(await messagesProbe(hang, { prefillMs: 100 }, { type: 'model', id: MODEL }));
    expect(Date.now() - started).toBeLessThan(3000);
    expect(r.capabilities.contextLength).toBeNull();
    expect(r.prices).toBeNull();
    expect(r.prefill[0]?.outcome).toBe('timeout');
    const broken = catalogue(() => json({ error: 'down' }, 503));
    const b = ok(await messagesProbe(broken, {}, { type: 'model', id: MODEL }));
    expect(b.prices).toBeNull();
    expect(b.sources).toEqual({ contextLength: null, maxOutputTokens: null, prices: null });
  });

  it("reads OpenRouter's public list without the key, even for an OpenRouter endpoint", async () => {
    const list = {
      data: [
        {
          id: 'qwen/qwen3-8b',
          context_length: 128000,
          pricing: { prompt: '0.000000035', completion: '0.000000138' },
          top_provider: { max_completion_tokens: 20000 },
        },
      ],
    };
    const prefill = catalogue(() => json(list));
    // The endpoint's own /models fails, so its record is missing and the public list fills in.
    const endpoint = routed((req) =>
      req.method === 'GET'
        ? json({ error: { message: 'down' } }, 503)
        : chatServer({ model: 'qwen/qwen3-8b', reasoning: null, basePath: '/api/v1' })(req),
    );
    const r = ok(
      await probeEndpoint({
        wire: 'chat_completions',
        baseUrl: 'https://openrouter.ai/api/v1',
        model: 'qwen/qwen3-8b',
        key: new EndpointKey(KEY),
        fetch: endpoint,
        prefillFetch: prefill,
      }),
    );
    expect(prefill.seen.map((s) => s.url)).toEqual(['https://openrouter.ai/api/v1/models']);
    expect(prefill.seen[0]?.headers.authorization).toBeUndefined();
    expect(r.capabilities.contextLength).toBe(128_000);
    expect(r.sources).toEqual({
      contextLength: 'openrouter',
      maxOutputTokens: 'openrouter',
      prices: 'openrouter',
    });
    expect(r.prices?.standard.inputNanosPerMTok).toBe(35_000_000);
  });

  it('asks nothing for a self-hosted endpoint', async () => {
    const prefill = catalogue();
    ok(
      await probeEndpoint({
        wire: 'chat_completions',
        baseUrl: 'http://127.0.0.1:11434/v1',
        model: 'qwen3:8b',
        key: null,
        fetch: routed(chatServer({ model: 'qwen3:8b', reasoning: null })),
        prefillFetch: prefill,
      }),
    );
    expect(prefill.seen).toEqual([]);
  });
});
