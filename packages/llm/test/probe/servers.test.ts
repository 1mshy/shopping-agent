// The Chat Completions probe against synthetic servers. There are no recordings of Ollama,
// llama.cpp, vLLM, OpenRouter or OpenAI yet (deferred by the owner, P§2 "Probe matrix"): each
// server below is written from the reply shapes it documents, and is synthetic. What each test
// pins is the probe's reading of those shapes, not any server's real behaviour.
import { type EndpointCapabilities, UNKNOWN_CAPABILITIES } from '@agentic-dasher/shared';
import { describe, expect, it } from 'vitest';
import { chooseRung, EndpointKey, type ProbeResult, probeEndpoint } from '../../src/index.ts';
import { cpuClock } from '../thread-cpu.ts';
import { type ChatServer, chatServer, routed } from './helpers.ts';

const KEY = 'sk-test-0123456789abcdefghijklmnop';

async function probe(server: ChatServer, baseUrl: string, key: string | null = KEY) {
  const fetch = routed(chatServer(server));
  const result = await probeEndpoint({
    wire: 'chat_completions',
    baseUrl,
    model: server.model,
    key: key === null ? null : new EndpointKey(key),
    fetch,
    prefill: false,
  });
  return { result, fetch };
}

function capsOf(result: ProbeResult): Omit<EndpointCapabilities, 'outputTokensPerSecond'> {
  if (!result.ok) throw new Error(`the probe failed: ${result.reason} ${result.message}`);
  const { outputTokensPerSecond: _rate, ...caps } = result.capabilities;
  return caps;
}

const OLLAMA: ChatServer = {
  model: 'qwen3:8b',
  // https://github.com/ollama/ollama/blob/main/docs/openai.md and docs/api.md (/api/show).
  models: {
    object: 'list',
    data: [{ id: 'qwen3:8b', object: 'model', created: 1_750_000_000, owned_by: 'library' }],
  },
  show: {
    parameters: 'num_ctx                        8192\nstop                           "<|im_end|>"',
    model_info: { 'general.architecture': 'qwen3', 'qwen3.context_length': 40960 },
    capabilities: ['completion', 'tools', 'thinking'],
  },
  reasoning: 'reasoning',
  offSwitch: 'honoured',
  ignoresToolChoice: true,
};

const LLAMACPP: ChatServer = {
  model: 'local',
  // https://github.com/ggml-org/llama.cpp/blob/master/tools/server/README.md (/props, /v1/models),
  // served with --reasoning-format none, so reasoning stays in the text as <think> tags.
  models: {
    object: 'list',
    data: [
      { id: 'model.gguf', object: 'model', owned_by: 'llamacpp', meta: { n_ctx_train: 40960 } },
    ],
  },
  props: {
    default_generation_settings: { n_ctx: 16384, params: { n_predict: -1 } },
    total_slots: 1,
  },
  reasoning: 'think',
  offSwitch: 'ignored',
  refuse: ['tool_choice_none'],
};

const VLLM: ChatServer = {
  model: 'Qwen/Qwen3-8B',
  // https://docs.vllm.ai/en/latest/serving/openai_compatible_server.html and features/reasoning_outputs.
  models: {
    object: 'list',
    data: [{ id: 'Qwen/Qwen3-8B', object: 'model', owned_by: 'vllm', max_model_len: 32768 }],
  },
  reasoning: 'reasoning_content',
  offSwitch: 'ignored',
};

const OPENROUTER: ChatServer = {
  model: 'qwen/qwen3-8b',
  basePath: '/api/v1',
  // https://openrouter.ai/docs/api-reference/list-available-models and docs/use-cases/reasoning-tokens.
  models: {
    data: [
      {
        id: 'qwen/qwen3-8b',
        context_length: 128000,
        pricing: {
          prompt: '0.000000035',
          completion: '0.000000138',
          input_cache_read: '0.00000001',
        },
        top_provider: { context_length: 128000, max_completion_tokens: 20000, is_moderated: false },
      },
    ],
  },
  reasoning: 'reasoning',
  offSwitch: 'honoured',
  cachedTokens: true,
  enforcesStrict: true,
};

const OPENAI: ChatServer = {
  model: 'gpt-5-mini',
  // https://platform.openai.com/docs/api-reference/chat: a reasoning model refuses max_tokens and
  // reports reasoning only as a count; prompt caching reports cached_tokens.
  models: { object: 'list', data: [{ id: 'gpt-5-mini', object: 'model', owned_by: 'system' }] },
  reasoning: 'hidden',
  refuse: ['max_tokens', 'reasoning_none'],
  cachedTokens: true,
  enforcesStrict: true,
};

describe('synthetic servers (documented reply shapes, not recordings)', () => {
  it('Ollama: /api/show num_ctx, the reasoning field, an off switch, tool_choice ignored', async () => {
    const { result } = await probe(OLLAMA, 'http://127.0.0.1:11434/v1', null);
    expect(capsOf(result)).toEqual({
      contextLength: 8192,
      maxOutputTokens: null,
      maxTokensField: 'max_tokens',
      supportsDeveloperRole: 'yes',
      supportsUsageInStreaming: 'yes',
      thinkingFormat: 'reasoning',
      supportsTools: 'yes',
      requiresToolResultName: 'no',
      // It ignores tool_choice: the greeting got a text answer, tool_choice none a tool call.
      supportsForcedToolChoice: 'no',
      supportsParallelToolCalls: 'yes',
      supportsToolChoiceNone: 'no',
      supportsJsonSchema: 'yes',
      // It ignores strict: the store outside the enum came back.
      supportsStrictMode: 'no',
      supportsJsonObject: 'yes',
      supportsReasoningOff: 'yes',
      reasoningOffSwitch: 'disabled',
      effortLevels: null,
      cachedTokensSeen: 'no',
    });
  });

  it('llama.cpp: /props n_ctx, <think> tags, an ignored switch, tool_choice none refused', async () => {
    const { result } = await probe(LLAMACPP, 'http://127.0.0.1:8080/v1', null);
    expect(capsOf(result)).toMatchObject({
      contextLength: 16384,
      thinkingFormat: 'think_tags',
      supportsToolChoiceNone: 'no',
      supportsReasoningOff: 'no',
      reasoningOffSwitch: 'none',
      supportsJsonSchema: 'yes',
      cachedTokensSeen: 'no',
    });
  });

  it('vLLM: max_model_len from /models, reasoning_content', async () => {
    const { result, fetch } = await probe(VLLM, 'http://10.0.0.5:8000/v1');
    expect(capsOf(result)).toMatchObject({
      contextLength: 32768,
      thinkingFormat: 'reasoning_content',
      reasoningOffSwitch: 'none',
      supportsToolChoiceNone: 'yes',
    });
    // The context came from /models: no side door was asked.
    expect(fetch.seen.map((s) => s.path)).not.toContain('/props');
  });

  it('OpenRouter: the model record gives context, output cap and prices; cached tokens seen', async () => {
    const { result } = await probe(OPENROUTER, 'https://openrouter.ai/api/v1');
    expect(capsOf(result)).toMatchObject({
      contextLength: 128000,
      maxOutputTokens: 20000,
      thinkingFormat: 'reasoning',
      cachedTokensSeen: 'yes',
      reasoningOffSwitch: 'disabled',
    });
    if (!result.ok) throw new Error('failed');
    expect(result.sources).toEqual({
      contextLength: 'endpoint',
      maxOutputTokens: 'endpoint',
      prices: 'endpoint',
    });
    expect(result.prices).toEqual({
      currency: 'USD',
      standard: {
        inputNanosPerMTok: 35_000_000,
        outputNanosPerMTok: 138_000_000,
        cacheReadNanosPerMTok: 10_000_000,
        cacheWriteNanosPerMTok: null,
      },
      longPrompt: null,
    });
  });

  it('OpenAI: max_completion_tokens after max_tokens is refused; hidden reasoning; no off switch', async () => {
    const { result, fetch } = await probe(OPENAI, 'https://api.openai.com/v1');
    expect(capsOf(result)).toMatchObject({
      maxTokensField: 'max_completion_tokens',
      supportsDeveloperRole: 'yes',
      thinkingFormat: 'none',
      reasoningOffSwitch: 'none',
      supportsReasoningOff: 'no',
      effortLevels: null,
      cachedTokensSeen: 'yes',
      supportsStrictMode: 'yes',
    });
    // After the refusal every completion used the measured field.
    const later = fetch.seen.filter((s) => s.path === '/v1/chat/completions').slice(2);
    expect(later.every((s) => 'max_completion_tokens' in s.body && !('max_tokens' in s.body))).toBe(
      true,
    );
  });
});

describe('thinkingFormat is what the replies show, never the model name', () => {
  const plain: ChatServer = { model: 'deepseek-r1:8b', models: { data: [] }, reasoning: null };

  it('a leading <think> block is think_tags', async () => {
    const { result } = await probe({ ...plain, reasoning: 'think' }, 'http://127.0.0.1:8080/v1');
    expect(capsOf(result).thinkingFormat).toBe('think_tags');
  });

  it('a bare closing </think> (the template opened the block) is think_tags', async () => {
    const { result } = await probe({ ...plain, reasoning: 'close' }, 'http://127.0.0.1:8080/v1');
    expect(capsOf(result).thinkingFormat).toBe('think_tags');
  });

  it('a reasoning_content field is reasoning_content', async () => {
    const { result } = await probe(
      { ...plain, reasoning: 'reasoning_content' },
      'http://127.0.0.1:8080/v1',
    );
    expect(capsOf(result).thinkingFormat).toBe('reasoning_content');
  });

  it('a model named for reasoning that shows none is none', async () => {
    const { result } = await probe(plain, 'http://127.0.0.1:8080/v1');
    expect(capsOf(result).thinkingFormat).toBe('none');
  });
});

/**
 * Every capability field the structured-output ladder (structured/rung.ts), the request builders
 * (chat-completions/request.ts, anthropic/request.ts via seam.ts effectiveEffort), the Chat
 * Completions reply reader (thinkingFormat) and the harness (agent run loop: supportsToolChoiceNone,
 * contextLength) consult.
 */
const CONSUMED: readonly Exclude<keyof EndpointCapabilities, 'outputTokensPerSecond'>[] = [
  'supportsJsonSchema',
  'supportsStrictMode',
  'supportsJsonObject',
  'supportsTools',
  'supportsForcedToolChoice',
  'supportsParallelToolCalls',
  'supportsToolChoiceNone',
  'supportsDeveloperRole',
  'requiresToolResultName',
  'supportsUsageInStreaming',
  'maxTokensField',
  'thinkingFormat',
  'supportsReasoningOff',
  'reasoningOffSwitch',
  'effortLevels',
  'contextLength',
];

describe('the flags the ladder and the adapters read are the ones the probe sets', () => {
  it('a server that does everything leaves none of them unknown on this wire', async () => {
    // effortLevels stays null on this wire unless the field is refused outright: which levels a
    // server takes is not probed (null sends the level asked for).
    const { result } = await probe(OPENROUTER, 'https://openrouter.ai/api/v1');
    const caps = capsOf(result);
    const left = CONSUMED.filter(
      (k) => caps[k] === 'unknown' || (caps[k] === null && k !== 'effortLevels'),
    );
    expect(left).toEqual([]);
    expect(
      chooseRung('chat_completions', {
        ...(result.ok ? result.capabilities : UNKNOWN_CAPABILITIES),
      }),
    ).toEqual({
      rung: 'json_schema',
      strict: true,
      forced: false,
    });
  });

  it('a server that takes no reasoning_effort at all gets empty levels, so it is never sent', async () => {
    const { result } = await probe(
      { ...VLLM, refuse: ['reasoning_effort'] },
      'http://10.0.0.5:8000/v1',
    );
    expect(capsOf(result)).toMatchObject({
      effortLevels: [],
      reasoningOffSwitch: 'none',
      supportsReasoningOff: 'no',
    });
  });
});

describe("Ollama's parameters text", () => {
  const contextOf = async (parameters: string) => {
    const server = { ...OLLAMA, show: { ...(OLLAMA.show as object), parameters } };
    const { result } = await probe(server, 'http://127.0.0.1:11434/v1', null);
    return capsOf(result).contextLength;
  };

  it.each([
    ['stop "x"\n\n \tnum_ctx  4096 \n', 4096],
    ['num_ctx\n4096', 4096],
    ['a num_ctx 4096', null],
    ['num_ctx 4096 b', null],
  ])('%j gives the context %s', async (parameters, context) => {
    expect(await contextOf(parameters)).toBe(context);
  });

  it('is read in time in proportion to its length', async () => {
    const spent = cpuClock();
    expect(await contextOf(`${'\n'.repeat(400_000)}num_ctx 4096`)).toBe(4096);
    expect(await contextOf('\n'.repeat(400_000))).toBeNull();
    expect(spent()).toBeLessThan(2_000);
  });
});
