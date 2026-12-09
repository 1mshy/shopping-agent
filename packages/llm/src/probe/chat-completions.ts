// The seven steps on the Chat Completions wire (S§5.7). Every request goes through the adapter:
// completions through `call`, side doors through `fetchJson`. The capabilities each request is
// built with are the ones measured so far plus the one flag the request tests, so the body is
// exactly what the adapter sends once the flag is set; nothing is guessed from the model or host.
import {
  type EndpointCapabilities,
  type EndpointPrices,
  type MaxTokensField,
  type ThinkingFormat,
  UNKNOWN_CAPABILITIES,
} from '@agentic-dasher/shared';
import type { ChatCompletionsAdapter } from '../chat-completions/adapter.ts';
import type { EndpointKey } from '../seam/key.ts';
import { opaqueData, type WireEndpoint, type WireRequest } from '../seam/seam.ts';
import {
  ask,
  COUNT,
  cacheVerdict,
  callsOf,
  GET_PRICE,
  JSON_QUESTION,
  LONG_PREFIX,
  modeVerdict,
  PARALLEL_QUESTION,
  PRICE_QUESTION,
  PRIME_QUESTION,
  PROBE_CAPS,
  PRODUCT,
  type ProbeStep,
  READY,
  RECORD_QUESTION,
  rate,
  refused,
  replyOf,
  SYSTEM,
  seenOf,
  toolVerdict,
  user,
} from './common.ts';
import { perTokenPrices } from './prefill.ts';
import type { Outcome, ProbeRun } from './run.ts';

type Obj = Record<string, unknown>;
const obj = (v: unknown): Obj =>
  typeof v === 'object' && v !== null && !Array.isArray(v) ? (v as Obj) : {};
const positive = (v: unknown): number | null =>
  typeof v === 'number' && Number.isSafeInteger(v) && v > 0 ? v : null;
const MAX_SIDE_DOOR_BYTES = 16 * 1024 * 1024;

/** `num_ctx` from Ollama's `parameters` text, else the architecture's `context_length`. */
function ollamaContext(show: Obj): number | null {
  const set = /(?:^|\n)\s*num_ctx\s+([0-9]{1,9})\s*(?:\n|$)/.exec(String(show.parameters ?? ''));
  if (set?.[1] !== undefined) return positive(Number(set[1]));
  const info = obj(show.model_info);
  const arch = info['general.architecture'];
  return typeof arch === 'string' ? positive(info[`${arch}.context_length`]) : null;
}

/** What the replies showed of reasoning: the field names, and whether any reply was complete. */
class Reasoning {
  readonly fields = new Set<string>();
  complete = false;

  add(r: Outcome): void {
    const reply = replyOf(r);
    if (reply === null) return;
    for (const p of reply.content) {
      if (p.type === 'opaque') this.fields.add(String(obj(opaqueData(p)).field));
    }
    if (reply.stop.kind === 'end_turn' || reply.stop.kind === 'tool_use') this.complete = true;
  }

  /** `think_tags` for a leading block or a bare closing tag, else the field seen, else none. */
  format(): ThinkingFormat {
    for (const f of ['think_tags', 'reasoning_content', 'reasoning', 'thinking_blocks'] as const) {
      if (this.fields.has(f)) return f;
    }
    return this.complete ? 'none' : 'unknown';
  }
}

export function chatCompletionsSteps(
  run: ProbeRun,
  adapter: ChatCompletionsAdapter,
  target: { readonly baseUrl: string; readonly model: string; readonly key: EndpointKey | null },
  found: { prices: EndpointPrices | null },
): { readonly steps: ProbeStep[]; readonly finish: () => Partial<EndpointCapabilities> } {
  const reasoning = new Reasoning();
  // Requests are built with: the flags measured so far; no reasoning_effort (empty levels) unless
  // step 6 asks; think tags read in both shapes, so the probe sees either.
  const endpoint = (
    caps: EndpointCapabilities,
    test: Partial<EndpointCapabilities>,
  ): WireEndpoint => ({
    ...target,
    capabilities: {
      ...UNKNOWN_CAPABILITIES,
      maxTokensField: caps.maxTokensField,
      supportsUsageInStreaming: caps.supportsUsageInStreaming,
      thinkingFormat: 'think_tags',
      effortLevels: [],
      ...test,
    },
  });
  const call = async (
    caps: EndpointCapabilities,
    test: Partial<EndpointCapabilities>,
    asked: string,
    over: Partial<WireRequest>,
    primary = false,
  ): Promise<Outcome> => {
    const r = await adapter.call(endpoint(caps, test), ask(run, over));
    reasoning.add(r);
    run.note(`POST /chat/completions: ${asked}`, r, seenOf(r), primary);
    return r;
  };
  const side = async (path: string, from: 'base' | 'origin', body?: Obj) => {
    const r = await adapter.fetchJson(
      { ...target, capabilities: UNKNOWN_CAPABILITIES },
      {
        path,
        from,
        ...run.limits(),
        maxBytes: MAX_SIDE_DOOR_BYTES,
        ...(body ? { body: body as never } : {}),
      },
    );
    return r;
  };

  const steps: ProbeStep[] = [
    {
      name: 'model list and side doors',
      run: async () => {
        const list = await side('/models', 'base');
        const data = list.ok ? obj(list.value).data : undefined;
        const item = Array.isArray(data)
          ? data.map(obj).find((m) => m.id === target.model)
          : undefined;
        // OpenRouter's record has `context_length` and `top_provider`; vLLM's `max_model_len`.
        let context = positive(item?.context_length) ?? positive(item?.max_model_len);
        const output = positive(obj(item?.top_provider).max_completion_tokens);
        if (item?.pricing !== undefined) found.prices = perTokenPrices(item.pricing);
        run.note(
          'GET /models',
          list,
          { modelListed: item !== undefined, contextLength: context },
          true,
        );
        if (run.stop !== null) return { flags: {} };
        if (context === null) {
          const props = await side('/props', 'origin');
          const settings = props.ok ? obj(obj(props.value).default_generation_settings) : {};
          context = positive(settings.n_ctx);
          run.note('GET /props (llama.cpp)', props, { n_ctx: context });
        }
        if (context === null) {
          const show = await side('/api/show', 'origin', { model: target.model });
          context = show.ok ? ollamaContext(obj(show.value)) : null;
          run.note('POST /api/show (Ollama)', show, { contextLength: context });
        }
        return { flags: { contextLength: context, maxOutputTokens: output } };
      },
    },
    {
      name: 'streamed completion',
      run: async (caps) => {
        const count = (field: MaxTokensField) =>
          call(
            caps,
            { maxTokensField: field },
            `${field} ${PROBE_CAPS.count}, stream with usage`,
            {
              messages: [user(COUNT)],
            },
            field === 'max_tokens',
          );
        // The cap is honoured when the output stays within it (or, with no usage, it stopped there).
        const honoured = (r: Outcome) => {
          const reply = replyOf(r);
          if (reply === null) return false;
          const out = reply.usage['gen_ai.usage.output_tokens'];
          return out !== null ? out <= PROBE_CAPS.count : reply.stop.kind === 'truncated';
        };
        let field: MaxTokensField = 'max_tokens';
        let r = await count(field);
        if (run.stop !== null) return { flags: {} };
        if (refused(r) || (replyOf(r) !== null && !honoured(r))) {
          field = 'max_completion_tokens';
          r = await count(field);
        }
        const reply = replyOf(r);
        const streamedUsage =
          reply !== null &&
          reply.timing.firstTokenMs !== null &&
          reply.usage['gen_ai.usage.output_tokens'] !== null;
        const dev = await call(
          caps,
          { maxTokensField: honoured(r) ? field : 'unknown', supportsDeveloperRole: 'yes' },
          'developer role',
          {
            system: [{ text: `${SYSTEM} ${READY}` }],
            messages: [user('Go.')],
            maxOutputTokens: PROBE_CAPS.developer,
          },
        );
        const devReply = replyOf(dev);
        return {
          flags: {
            maxTokensField: honoured(r) ? field : 'unknown',
            supportsUsageInStreaming: reply === null ? 'unknown' : streamedUsage ? 'yes' : 'no',
            outputTokensPerSecond: rate(r),
            supportsDeveloperRole: refused(dev)
              ? 'no'
              : devReply !== null &&
                  /\bready\b/i.test(
                    devReply.content.map((p) => (p.type === 'text' ? p.text : '')).join(''),
                  )
                ? 'yes'
                : 'unknown',
          },
          note: 'thinkingFormat is decided from the replies of every step',
        };
      },
    },
    {
      name: 'tool call (auto)',
      run: async (caps) => {
        const question = user(PRICE_QUESTION);
        const r = await call(caps, {}, 'one tool, tool_choice auto', {
          messages: [question],
          tools: [GET_PRICE],
          maxOutputTokens: PROBE_CAPS.tool,
        });
        const reply = replyOf(r);
        const first = reply?.content.find((p) => p.type === 'tool_call');
        let named: 'yes' | 'no' | 'unknown' = 'unknown';
        if (reply !== null && first?.type === 'tool_call') {
          const back = (flag: 'yes' | 'no') =>
            call(
              caps,
              { requiresToolResultName: flag },
              `tool result ${flag === 'yes' ? 'with' : 'without'} its name`,
              {
                messages: [
                  question,
                  { role: 'assistant', content: reply.content },
                  {
                    role: 'tool_result',
                    callId: first.id,
                    name: first.name,
                    content: '{"status":"not_found"}',
                    isError: false,
                  },
                ],
                tools: [GET_PRICE],
                maxOutputTokens: PROBE_CAPS.toolResult,
              },
            );
          const plain = await back('no');
          if (replyOf(plain) !== null) named = 'no';
          else if (refused(plain) && replyOf(await back('yes')) !== null) named = 'yes';
        }
        return { flags: { supportsTools: toolVerdict(r), requiresToolResultName: named } };
      },
    },
    {
      name: 'tool_choice required and parallel; tool_choice none',
      run: async (caps) => {
        const forced = (parallel: boolean) =>
          call(
            caps,
            parallel ? { supportsParallelToolCalls: 'yes' } : {},
            `tool_choice required${parallel ? ', parallel_tool_calls true' : ''}`,
            {
              messages: [user(PARALLEL_QUESTION)],
              tools: [GET_PRICE],
              toolChoice: { type: 'required' },
              maxOutputTokens: PROBE_CAPS.forced,
            },
          );
        let r = await forced(true);
        let parallelRefused = false;
        if (refused(r)) {
          r = await forced(false);
          parallelRefused = replyOf(r) !== null;
        }
        const calls = callsOf(r);
        const none = await call(caps, {}, 'tool_choice none', {
          messages: [user(PRICE_QUESTION)],
          tools: [GET_PRICE],
          toolChoice: { type: 'none' },
          maxOutputTokens: PROBE_CAPS.none,
        });
        const noneCalls = callsOf(none);
        return {
          flags: {
            supportsForcedToolChoice:
              calls === null ? (refused(r) ? 'no' : 'unknown') : calls > 0 ? 'yes' : 'no',
            supportsParallelToolCalls:
              (calls ?? 0) >= 2 ? 'yes' : parallelRefused ? 'no' : 'unknown',
            supportsToolChoiceNone:
              noneCalls === null
                ? refused(none)
                  ? 'no'
                  : 'unknown'
                : noneCalls === 0
                  ? 'yes'
                  : 'no',
          },
        };
      },
    },
    {
      name: 'json_schema strict, a strict tool, json_object',
      run: async (caps) => {
        const schema = await call(caps, {}, 'response_format json_schema, strict', {
          messages: [user(RECORD_QUESTION)],
          output: { rung: 'json_schema', name: 'product_record', schema: PRODUCT },
          maxOutputTokens: PROBE_CAPS.schema,
        });
        const strict = await call(caps, {}, 'one tool sent strict', {
          messages: [user(PRICE_QUESTION)],
          tools: [{ ...GET_PRICE, strict: true }],
          toolChoice:
            caps.supportsForcedToolChoice === 'yes' ? { type: 'required' } : { type: 'auto' },
          maxOutputTokens: PROBE_CAPS.tool,
        });
        const object = await call(caps, {}, 'response_format json_object', {
          messages: [user(JSON_QUESTION)],
          output: { rung: 'json_object', name: 'product_record', schema: PRODUCT },
          maxOutputTokens: PROBE_CAPS.schema,
        });
        return {
          flags: {
            supportsJsonSchema: modeVerdict(schema),
            supportsStrictMode: toolVerdict(strict),
            supportsJsonObject: modeVerdict(object),
          },
        };
      },
    },
    {
      name: 'reasoning-off switch',
      run: async (caps) => {
        const levels = { effortLevels: null, supportsReasoningOff: 'unknown' } as const;
        const prime = { messages: [user(PRIME_QUESTION)], maxOutputTokens: PROBE_CAPS.reasoning };
        const off = await call(caps, levels, 'reasoning_effort none', { ...prime, effort: 'off' });
        const low = await call(caps, levels, 'reasoning_effort low', { ...prime, effort: 'low' });
        const offReply = replyOf(off);
        const thought =
          offReply !== null &&
          ((offReply.usage['gen_ai.usage.reasoning.output_tokens'] ?? 0) > 0 ||
            offReply.content.some((p) => p.type === 'opaque'));
        const sw =
          offReply === null
            ? refused(off)
              ? 'none'
              : 'unknown'
            : thought
              ? 'none'
              : offReply.stop.kind === 'truncated'
                ? 'unknown'
                : 'disabled';
        return {
          flags: {
            reasoningOffSwitch: sw,
            supportsReasoningOff: sw === 'unknown' ? 'unknown' : sw === 'none' ? 'no' : 'yes',
            // Both refused: the field is not taken at all, so it is never sent.
            effortLevels: refused(off) && refused(low) ? [] : null,
          },
        };
      },
    },
    {
      name: 'cached tokens on a repeated prefix',
      run: async (caps) => {
        const cached = (word: string) =>
          call(caps, {}, `a ${LONG_PREFIX.length}-character system prefix, then "${word}"`, {
            system: [{ text: LONG_PREFIX }],
            messages: [user(`Reply with the single word: ${word}.`)],
            maxOutputTokens: PROBE_CAPS.cache,
            cachePrefix: true,
          });
        const first = await cached('ready');
        const second = await cached('done');
        return { flags: { cachedTokensSeen: cacheVerdict(first, second) } };
      },
    },
  ];
  return { steps, finish: () => ({ thinkingFormat: reasoning.format() }) };
}
