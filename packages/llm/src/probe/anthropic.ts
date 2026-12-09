// The seven steps on the Messages wire (S§5.7). Step 1 reads `GET /v1/models/{id}`, and what the
// Models API states (limits, structured outputs, thinking types, effort levels) is recorded, not
// probed again. Every request goes through the Messages adapter, so none carries a sampling
// parameter, a prefill or a thinking budget (`requestRuleViolations` refuses such a body before it
// is sent). Flags the wire fixes (one cap field, no developer role, no tool-result name, no
// json_object mode) are set by this wire's probe and say so.
import {
  type CapabilityFlag,
  EFFORT_LEVELS,
  type EffortLevel,
  type EndpointCapabilities,
  type ReasoningEffort,
  type ReasoningOffSwitch,
} from '@agentic-dasher/shared';
import type { MessagesAdapter } from '../anthropic/adapter.ts';
import type { EndpointKey } from '../seam/key.ts';
import type { WireEndpoint, WireRequest } from '../seam/seam.ts';
import {
  ask,
  COUNT,
  cacheVerdict,
  callsOf,
  GET_PRICE,
  LONG_PREFIX,
  modeVerdict,
  PARALLEL_QUESTION,
  PRICE_QUESTION,
  PRIME_QUESTION,
  PROBE_CAPS,
  PRODUCT,
  type ProbeStep,
  RECORD_QUESTION,
  rate,
  refused,
  replyOf,
  seenOf,
  toolVerdict,
  user,
} from './common.ts';
import type { Outcome, ProbeRun } from './run.ts';

const STATED = 'stated by the Models API, not probed again';
const isLevel = (l: string): l is EffortLevel => (EFFORT_LEVELS as readonly string[]).includes(l);

/**
 * The effort of the probe's own requests: reasoning off where the model can switch it off, else
 * its lowest level, else `low` (accepted by every model whose record lists levels).
 */
function effortFor(caps: EndpointCapabilities): ReasoningEffort {
  if (caps.supportsReasoningOff === 'yes') return 'off';
  return caps.effortLevels?.[0] ?? 'low';
}

export function messagesSteps(
  run: ProbeRun,
  adapter: MessagesAdapter,
  target: { readonly baseUrl: string; readonly model: string; readonly key: EndpointKey | null },
): { readonly steps: ProbeStep[]; readonly finish: () => Partial<EndpointCapabilities> } {
  let thinking: 'thinking_blocks' | 'none' | 'unknown' = 'unknown';
  const endpoint = (caps: EndpointCapabilities): WireEndpoint => ({
    ...target,
    capabilities: caps,
  });
  const call = async (
    caps: EndpointCapabilities,
    asked: string,
    over: Partial<WireRequest>,
    primary = false,
  ): Promise<Outcome> => {
    const r = await adapter.call(endpoint(caps), ask(run, { effort: effortFor(caps), ...over }));
    const reply = replyOf(r);
    if (reply?.content.some((p) => p.type === 'opaque')) thinking = 'thinking_blocks';
    run.note(`POST /v1/messages: ${asked}`, r, seenOf(r), primary);
    return r;
  };

  const steps: ProbeStep[] = [
    {
      name: 'model record',
      run: async (caps) => {
        const r = await adapter.getModel(endpoint(caps), run.limits());
        const m = r.ok ? r.value : null;
        const types = m?.thinkingTypes;
        const sw: ReasoningOffSwitch =
          types === undefined
            ? 'unknown'
            : types.disabled === true
              ? 'disabled'
              : types.betweenTools === true
                ? 'between_tools'
                : types.disabled === false && types.betweenTools === false
                  ? 'none'
                  : 'unknown';
        const caps1 = m?.capabilities;
        const tree =
          typeof caps1 === 'object' && caps1 !== null && !Array.isArray(caps1) ? caps1 : {};
        const thinks = (tree as { thinking?: { supported?: unknown } }).thinking?.supported;
        if (thinks === true) thinking = 'thinking_blocks';
        if (thinks === false) thinking = 'none';
        const stated = (b: boolean | null | undefined): CapabilityFlag =>
          b === true ? 'yes' : b === false ? 'no' : 'unknown';
        run.note(
          `GET /v1/models/${target.model}`,
          r,
          m === null
            ? {}
            : {
                max_input_tokens: m.maxInputTokens,
                max_tokens: m.maxOutputTokens,
                effort: m.effortLevels === null ? null : [...m.effortLevels],
                thinkingTypes: { ...types },
                structuredOutputs: m.structuredOutputs,
              },
          true,
        );
        return {
          flags: {
            contextLength: m?.maxInputTokens ?? null,
            maxOutputTokens: m?.maxOutputTokens ?? null,
            effortLevels:
              m?.effortLevels === null || m === null ? null : m.effortLevels.filter(isLevel),
            reasoningOffSwitch: sw,
            supportsReasoningOff: sw === 'unknown' ? 'unknown' : sw === 'none' ? 'no' : 'yes',
            supportsJsonSchema: stated(m?.structuredOutputs),
          },
        };
      },
    },
    {
      name: 'streamed completion',
      run: async (caps) => {
        const r = await call(
          caps,
          `max_tokens ${PROBE_CAPS.count}, streamed`,
          { messages: [user(COUNT)] },
          true,
        );
        const reply = replyOf(r);
        const out = reply?.usage['gen_ai.usage.output_tokens'] ?? null;
        return {
          flags: {
            maxTokensField: 'max_tokens',
            supportsDeveloperRole: 'no',
            supportsUsageInStreaming: reply === null ? 'unknown' : out !== null ? 'yes' : 'no',
            outputTokensPerSecond: rate(r),
          },
          note: 'max_tokens is the only cap field and the system prompt is top-level (no developer role): fixed by the wire',
        };
      },
    },
    {
      name: 'tool call (auto)',
      run: async (caps) => {
        const r = await call(caps, 'one tool, tool_choice auto', {
          messages: [user(PRICE_QUESTION)],
          tools: [GET_PRICE],
          maxOutputTokens: PROBE_CAPS.tool,
        });
        return {
          flags: { supportsTools: toolVerdict(r), requiresToolResultName: 'no' },
          note: 'a tool_result has no name field on this wire',
        };
      },
    },
    {
      name: 'tool_choice any (forced) and parallel; tool_choice none',
      run: async (caps) => {
        const r = await call(caps, 'tool_choice any', {
          messages: [user(PARALLEL_QUESTION)],
          tools: [GET_PRICE],
          toolChoice: { type: 'required' },
          maxOutputTokens: PROBE_CAPS.forced,
        });
        const none = await call(caps, 'tool_choice none', {
          messages: [user(PRICE_QUESTION)],
          tools: [GET_PRICE],
          toolChoice: { type: 'none' },
          maxOutputTokens: PROBE_CAPS.none,
        });
        const calls = callsOf(r);
        const noneCalls = callsOf(none);
        return {
          flags: {
            // A refused forced choice is a flag (no), not a failed probe.
            supportsForcedToolChoice:
              calls === null ? (refused(r) ? 'no' : 'unknown') : calls > 0 ? 'yes' : 'no',
            supportsParallelToolCalls: (calls ?? 0) >= 2 ? 'yes' : 'unknown',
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
      name: 'output_config.format and a strict tool',
      run: async (caps) => {
        let schema = caps.supportsJsonSchema;
        if (schema === 'unknown') {
          schema = modeVerdict(
            await call(caps, 'output_config.format json_schema', {
              messages: [user(RECORD_QUESTION)],
              output: { rung: 'json_schema', name: 'product_record', schema: PRODUCT },
              maxOutputTokens: PROBE_CAPS.schema,
            }),
          );
        }
        const strict = await call(caps, 'one tool sent strict: true', {
          messages: [user(PRICE_QUESTION)],
          tools: [{ ...GET_PRICE, strict: true }],
          toolChoice:
            caps.supportsForcedToolChoice === 'yes' ? { type: 'required' } : { type: 'auto' },
          maxOutputTokens: PROBE_CAPS.tool,
        });
        return {
          flags: {
            supportsJsonSchema: schema,
            supportsStrictMode: toolVerdict(strict),
            supportsJsonObject: 'no',
          },
          note: `json_object: this wire has no such mode${caps.supportsJsonSchema !== 'unknown' ? `; structured outputs ${STATED}` : ''}`,
        };
      },
    },
    {
      name: 'reasoning-off switch',
      run: async (caps) => {
        if (caps.reasoningOffSwitch !== 'unknown') {
          const { reasoningOffSwitch, supportsReasoningOff, effortLevels } = caps;
          const flags = { reasoningOffSwitch, supportsReasoningOff, effortLevels };
          return { flags, note: `thinking types and effort levels ${STATED}` };
        }
        const prime = { messages: [user(PRIME_QUESTION)], maxOutputTokens: PROBE_CAPS.reasoning };
        const trial = (sw: 'disabled' | 'between_tools') =>
          call(
            { ...caps, reasoningOffSwitch: sw, supportsReasoningOff: 'unknown' },
            `thinking ${sw}`,
            { ...prime, effort: 'off' },
          );
        let sw: ReasoningOffSwitch = 'unknown';
        const disabled = await trial('disabled');
        if (replyOf(disabled) !== null) sw = 'disabled';
        else if (refused(disabled)) {
          const between = await trial('between_tools');
          sw = replyOf(between) !== null ? 'between_tools' : refused(between) ? 'none' : 'unknown';
        }
        return {
          flags: {
            reasoningOffSwitch: sw,
            supportsReasoningOff: sw === 'unknown' ? 'unknown' : sw === 'none' ? 'no' : 'yes',
          },
        };
      },
    },
    {
      name: 'cached tokens on a repeated prefix',
      run: async (caps) => {
        const cached = (word: string) =>
          call(
            caps,
            `a ${LONG_PREFIX.length}-character system prefix with a cache_control breakpoint, then "${word}"`,
            {
              system: [{ text: LONG_PREFIX }],
              messages: [user(`Reply with the single word: ${word}.`)],
              maxOutputTokens: PROBE_CAPS.cache,
              cachePrefix: true,
            },
          );
        const first = await cached('ready');
        const second = await cached('done');
        return { flags: { cachedTokensSeen: cacheVerdict(first, second) } };
      },
    },
  ];
  return { steps, finish: () => ({ thinkingFormat: thinking }) };
}
