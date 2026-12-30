// The seven steps on the Chat Completions wire (S§5.7). Every request goes through the adapter:
// completions through `call`, side doors through `fetchJson`. Step 2 finds the accepted baseline:
// the smallest request the adapter can send (`max_tokens`, not streamed), then `max_completion_tokens`
// if that is refused or not honoured, then `stream_options` added and kept only if accepted. Every
// later request is the baseline plus the one thing it probes, and a 400 or 422 is `no` only on
// such a request (a differential, `ProbeRun.refusedAlone`). Nothing is guessed from the model or
// the host, except which host's model record states prices (openrouter.ai).
import {
  type EndpointCapabilities,
  type EndpointPrices,
  type MaxTokensField,
  type ThinkingFormat,
  UNKNOWN_CAPABILITIES,
} from '@agentic-dasher/shared';
import type { ChatCompletionsAdapter } from '../chat-completions/adapter.ts';
import type { EndpointKey } from '../seam/key.ts';
import {
  type JsonValue,
  opaqueData,
  toolCallsOf,
  type WireEndpoint,
  type WireRequest,
} from '../seam/seam.ts';
import {
  ask,
  COUNT,
  cacheVerdict,
  callsOf,
  FORCED_GREETING,
  forcedVerdict,
  GET_PRICE,
  hostOf,
  JSON_QUESTION,
  LONG_PREFIX,
  modeVerdict,
  NO_BASELINE,
  NONE_QUESTION,
  noBaseline,
  noneVerdict,
  PARALLEL_QUESTION,
  PRIME_QUESTION,
  PROBE_CAPS,
  PROBE_SCHEMA,
  PRODUCT,
  type ProbeStep,
  READY,
  rate,
  refused,
  replyOf,
  SCHEMA_QUESTION,
  STRICT_QUESTION,
  STRICT_TOOL,
  SYSTEM,
  schemaVerdict,
  seenOf,
  strictVerdict,
  toolVerdict,
  user,
} from './common.ts';
import { readPerTokenPrices } from './prefill.ts';
import type { Outcome, ProbeRun } from './run.ts';

type Obj = Record<string, unknown>;
const obj = (v: unknown): Obj =>
  typeof v === 'object' && v !== null && !Array.isArray(v) ? (v as Obj) : {};
const positive = (v: unknown): number | null =>
  typeof v === 'number' && Number.isSafeInteger(v) && v > 0 ? v : null;
const MAX_SIDE_DOOR_BYTES = 16 * 1024 * 1024;

/**
 * Ollama's served context: `num_ctx` from `/api/show`'s `parameters` text, or unknown. Without it
 * the server runs its own default context, not the model's trained length, so that is not taken.
 */
function ollamaContext(show: Obj): { context: number | null; note: string | null } {
  // The space before the name is its own line's, so that a run of empty lines is read once.
  const set = /(?:^|\n)[^\S\n]*num_ctx\s+([0-9]{1,9})\s*(?:\n|$)/.exec(
    String(show.parameters ?? ''),
  );
  if (set?.[1] !== undefined) return { context: positive(Number(set[1])), note: null };
  return {
    context: null,
    note: "no num_ctx in /api/show's parameters: the server's own default context applies, not the model's trained length, so the context is unknown",
  };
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

/** The accepted baseline: its cap field, and whether it streams (with `stream_options`). */
interface Baseline {
  readonly field: 'max_tokens' | 'max_completion_tokens';
  readonly stream: boolean;
}

/** What one request probes (`probed`) and the fields it carries besides the baseline (`also`). */
interface Fields {
  readonly probed?: string;
  readonly also?: readonly string[];
}

/** An answer, and whether it refuses the probed thing on a differential. */
interface Asked {
  readonly r: Outcome;
  readonly alone: boolean;
}

export function chatCompletionsSteps(
  run: ProbeRun,
  adapter: ChatCompletionsAdapter,
  target: { readonly baseUrl: string; readonly model: string; readonly key: EndpointKey | null },
  found: { prices: EndpointPrices | null },
): { readonly steps: ProbeStep[]; readonly finish: () => Partial<EndpointCapabilities> } {
  const reasoning = new Reasoning();
  let baseline: Baseline = { field: 'max_tokens', stream: false };
  // Requests are built with: the baseline; no reasoning_effort (empty levels) unless step 6 asks;
  // think tags read in both shapes, so the probe sees either; and the one flag the request tests.
  const endpoint = (test: Partial<EndpointCapabilities>, base: Baseline): WireEndpoint => ({
    ...target,
    capabilities: {
      ...UNKNOWN_CAPABILITIES,
      maxTokensField: base.field,
      supportsUsageInStreaming: base.stream ? 'yes' : 'no',
      thinkingFormat: 'think_tags',
      effortLevels: [],
      ...test,
    },
  });
  const call = async (
    asked: string,
    test: Partial<EndpointCapabilities>,
    over: Partial<WireRequest>,
    fields: Fields = {},
    options: { readonly primary?: boolean; readonly base?: Baseline } = {},
  ): Promise<Asked> => {
    const r = await adapter.call(endpoint(test, options.base ?? baseline), ask(run, over));
    reasoning.add(r);
    run.note(`POST /chat/completions: ${asked}`, r, seenOf(r), options.primary ?? false);
    const also = fields.also ?? [];
    const alone = run.refusedAlone(r, also);
    if (replyOf(r) !== null)
      run.accept([...(fields.probed === undefined ? [] : [fields.probed]), ...also]);
    return { r, alone };
  };
  const side = async (path: string, from: 'base' | 'origin', body?: Obj) =>
    adapter.fetchJson(
      { ...target, capabilities: UNKNOWN_CAPABILITIES },
      {
        path,
        from,
        ...run.limits(),
        maxBytes: MAX_SIDE_DOOR_BYTES,
        ...(body ? { body: body as never } : {}),
      },
    );

  const steps: ProbeStep[] = [
    {
      // A side door's failure of any kind, 401 included, leaves its figures unknown: only the
      // chat request of step 2 decides whether the endpoint can be reached and authenticated.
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
        const seen: Record<string, JsonValue> = {
          modelListed: item !== undefined,
          contextLength: context,
        };
        // Per-token price strings are OpenRouter's form; another server's `pricing` may be per
        // million tokens or anything else, so it is not read.
        if (hostOf(target.baseUrl) === 'openrouter.ai' && item?.pricing !== undefined) {
          const read = readPerTokenPrices(item.pricing);
          found.prices = read.prices;
          if (read.note !== null) seen.priceNote = read.note;
        }
        run.note('GET /models', list, seen);
        if (context === null) {
          const props = await side('/props', 'origin');
          const settings = props.ok ? obj(obj(props.value).default_generation_settings) : {};
          context = positive(settings.n_ctx);
          run.note('GET /props (llama.cpp)', props, { n_ctx: context });
        }
        if (context === null) {
          const show = await side('/api/show', 'origin', { model: target.model });
          const read = show.ok ? ollamaContext(obj(show.value)) : { context: null, note: null };
          context = read.context;
          run.note('POST /api/show (Ollama)', show, {
            contextLength: context,
            ...(read.note === null ? {} : { note: read.note }),
          });
        }
        return { flags: { contextLength: context, maxOutputTokens: output } };
      },
    },
    {
      name: 'streamed completion',
      run: async () => {
        const count = (base: Baseline, primary: boolean) =>
          call(
            `${base.field} ${PROBE_CAPS.count}, ${base.stream ? 'streamed with stream_options' : 'not streamed'}`,
            {},
            { messages: [user(COUNT)] },
            base.stream ? { probed: 'stream_options' } : {},
            { primary, base },
          );
        // The cap is honoured when the output stays within it (or, with no usage, it stopped there).
        const honoured = (r: Outcome) => {
          const reply = replyOf(r);
          if (reply === null) return false;
          const out = reply.usage['gen_ai.usage.output_tokens'];
          return out !== null ? out <= PROBE_CAPS.count : reply.stop.kind === 'truncated';
        };
        const a = await count({ field: 'max_tokens', stream: false }, true);
        if (run.stop !== null) return { flags: {} };
        let chosen: { field: Baseline['field']; r: Outcome } | null =
          replyOf(a.r) !== null ? { field: 'max_tokens', r: a.r } : null;
        if (refused(a.r) || (chosen !== null && !honoured(a.r))) {
          const b = await count({ field: 'max_completion_tokens', stream: false }, false);
          if (replyOf(b.r) !== null && (chosen === null || honoured(b.r))) {
            chosen = { field: 'max_completion_tokens', r: b.r };
          }
        }
        const field: MaxTokensField =
          chosen !== null && honoured(chosen.r) ? chosen.field : 'unknown';
        const note = 'thinkingFormat is decided from the replies of every step';
        if (chosen === null) {
          const flags = {
            maxTokensField: field,
            supportsUsageInStreaming: 'unknown',
            outputTokensPerSecond: null,
            supportsDeveloperRole: 'unknown',
          } as const;
          return {
            flags,
            note: `${NO_BASELINE}; ${note}`,
            halt: noBaseline(a.r, (t) => run.keep(t)),
          };
        }
        run.acceptBaseline();
        baseline = { field: chosen.field, stream: false };
        const streamed = await count({ field: chosen.field, stream: true }, false);
        const reply = replyOf(streamed.r);
        const streamedUsage =
          reply !== null &&
          reply.timing.firstTokenMs !== null &&
          reply.usage['gen_ai.usage.output_tokens'] !== null;
        if (streamedUsage) baseline = { field: chosen.field, stream: true };
        const dev = await call(
          'developer role',
          { supportsDeveloperRole: 'yes' },
          {
            system: [{ text: `${SYSTEM} ${READY}` }],
            messages: [user('Go.')],
            maxOutputTokens: PROBE_CAPS.developer,
          },
          { probed: 'developer' },
        );
        const devReply = replyOf(dev.r);
        return {
          flags: {
            maxTokensField: field,
            supportsUsageInStreaming:
              reply !== null ? (streamedUsage ? 'yes' : 'no') : streamed.alone ? 'no' : 'unknown',
            outputTokensPerSecond: rate(streamed.r),
            supportsDeveloperRole: dev.alone
              ? 'no'
              : devReply !== null &&
                  /\bready\b/i.test(
                    devReply.content.map((p) => (p.type === 'text' ? p.text : '')).join(''),
                  )
                ? 'yes'
                : 'unknown',
          },
          note,
        };
      },
    },
    {
      // The two-price question, so a model that makes parallel calls shows it; one call leaves
      // that unknown (a model may simply choose one).
      name: 'tool call (auto)',
      run: async () => {
        const question = user(PARALLEL_QUESTION);
        const tools = await call(
          'two-price question, one tool, tool_choice auto',
          {},
          { messages: [question], tools: [GET_PRICE], maxOutputTokens: PROBE_CAPS.parallel },
          { probed: 'tools' },
        );
        const reply = replyOf(tools.r);
        const calls = reply === null ? [] : toolCallsOf(reply.content);
        let named: 'yes' | 'no' | 'unknown' = 'unknown';
        if (reply !== null && calls.length > 0) {
          // A tool result goes back for every call the reply made.
          const back = (flag: 'yes' | 'no') =>
            call(
              `tool results ${flag === 'yes' ? 'with' : 'without'} their names`,
              { requiresToolResultName: flag },
              {
                messages: [
                  question,
                  { role: 'assistant', content: reply.content },
                  ...calls.map((c) => ({
                    role: 'tool_result' as const,
                    callId: c.id,
                    name: c.name,
                    content: '{"status":"not_found"}',
                    isError: false,
                  })),
                ],
                tools: [GET_PRICE],
                maxOutputTokens: PROBE_CAPS.toolResult,
              },
              { probed: flag === 'yes' ? 'tool_result_name' : 'tool_result', also: ['tools'] },
            );
          const plain = await back('no');
          if (replyOf(plain.r) !== null) named = 'no';
          else if (plain.alone && replyOf((await back('yes')).r) !== null) named = 'yes';
        }
        return {
          flags: {
            supportsTools: toolVerdict(tools.r, tools.alone),
            requiresToolResultName: named,
            supportsParallelToolCalls: (callsOf(tools.r) ?? 0) >= 2 ? 'yes' : 'unknown',
          },
        };
      },
    },
    {
      name: 'tool_choice required and parallel_tool_calls; tool_choice none',
      run: async (caps) => {
        const forced = (parallel: boolean) =>
          call(
            `tool_choice required${parallel ? ', parallel_tool_calls true' : ''}`,
            parallel ? { supportsParallelToolCalls: 'yes' } : {},
            {
              messages: [user(FORCED_GREETING)],
              tools: [GET_PRICE],
              toolChoice: { type: 'required' },
              maxOutputTokens: PROBE_CAPS.forced,
            },
            {
              probed: 'tool_choice_required',
              also: parallel ? ['tools', 'parallel_tool_calls'] : ['tools'],
            },
          );
        const first = await forced(true);
        const parallelTaken = replyOf(first.r) !== null;
        // parallel_tool_calls is no only on a differential: refused with it, taken without it.
        let r = first;
        let parallelRefused = false;
        if (refused(first.r)) {
          r = await forced(false);
          parallelRefused = replyOf(r.r) !== null;
        }
        const none = await call(
          'tool_choice none',
          {},
          {
            messages: [user(NONE_QUESTION)],
            tools: [GET_PRICE],
            toolChoice: { type: 'none' },
            maxOutputTokens: PROBE_CAPS.none,
          },
          { probed: 'tool_choice_none', also: ['tools'] },
        );
        return {
          flags: {
            supportsForcedToolChoice: forcedVerdict(r.r, r.alone),
            // Two calls in step 3, and the field taken here: the adapter may send it.
            supportsParallelToolCalls: parallelRefused
              ? 'no'
              : parallelTaken && caps.supportsParallelToolCalls === 'yes'
                ? 'yes'
                : 'unknown',
            supportsToolChoiceNone: noneVerdict(none.r, none.alone),
          },
        };
      },
    },
    {
      name: 'json_schema strict, a strict tool with an enum, json_object',
      run: async (caps) => {
        const schema = await call(
          'response_format json_schema, strict, a key the prompt does not name',
          {},
          {
            messages: [user(SCHEMA_QUESTION)],
            output: { rung: 'json_schema', name: 'probe_record', schema: PROBE_SCHEMA },
            maxOutputTokens: PROBE_CAPS.schema,
          },
          // The builder sends `strict: true` inside response_format while strict mode is not
          // known, and no earlier request carried it: a 400 here is no differential (unknown).
          { probed: 'json_schema', also: ['response_format.strict'] },
        );
        const forcedOk = caps.supportsForcedToolChoice === 'yes';
        const strict = await call(
          'one tool sent strict, its store an enum, a store outside it asked for',
          {},
          {
            messages: [user(STRICT_QUESTION)],
            tools: [STRICT_TOOL],
            toolChoice: forcedOk ? { type: 'required' } : { type: 'auto' },
            maxOutputTokens: PROBE_CAPS.tool,
          },
          { probed: 'strict', also: forcedOk ? ['tools', 'tool_choice_required'] : ['tools'] },
        );
        const object = await call(
          'response_format json_object',
          {},
          {
            messages: [user(JSON_QUESTION)],
            output: { rung: 'json_object', name: 'product_record', schema: PRODUCT },
            maxOutputTokens: PROBE_CAPS.schema,
          },
          { probed: 'json_object' },
        );
        return {
          flags: {
            supportsJsonSchema: schemaVerdict(schema.r, schema.alone),
            supportsStrictMode: strictVerdict(strict.r, strict.alone),
            supportsJsonObject: modeVerdict(object.r, object.alone),
          },
        };
      },
    },
    {
      name: 'reasoning-off switch',
      run: async () => {
        const levels = { effortLevels: null, supportsReasoningOff: 'unknown' } as const;
        const prime = { messages: [user(PRIME_QUESTION)], maxOutputTokens: PROBE_CAPS.reasoning };
        const off = await call(
          'reasoning_effort none',
          levels,
          { ...prime, effort: 'off' },
          { probed: 'reasoning_effort_none' },
        );
        const low = await call(
          'reasoning_effort low',
          levels,
          { ...prime, effort: 'low' },
          { probed: 'reasoning_effort_low' },
        );
        const offReply = replyOf(off.r);
        const thought =
          offReply !== null &&
          ((offReply.usage['gen_ai.usage.reasoning.output_tokens'] ?? 0) > 0 ||
            offReply.content.some((p) => p.type === 'opaque'));
        const sw =
          offReply === null
            ? off.alone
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
            effortLevels: off.alone && low.alone ? [] : null,
          },
        };
      },
    },
    {
      name: 'cached tokens on a repeated prefix',
      run: async () => {
        const cached = (word: string) =>
          call(
            `a ${LONG_PREFIX.length}-character system prefix, then "${word}"`,
            {},
            {
              system: [{ text: LONG_PREFIX }],
              messages: [user(`Reply with the single word: ${word}.`)],
              maxOutputTokens: PROBE_CAPS.cache,
              cachePrefix: true,
            },
          );
        const first = await cached('ready');
        const second = await cached('done');
        return { flags: { cachedTokensSeen: cacheVerdict(first.r, second.r) } };
      },
    },
  ];
  return { steps, finish: () => ({ thinkingFormat: reasoning.format() }) };
}
