// The seven steps on the Messages wire (S§5.7). Step 1 reads `GET /v1/models/{id}`, and what the
// Models API states (limits, structured outputs, thinking types, effort levels) is recorded, not
// probed again. Every request goes through the Messages adapter, so none carries a sampling
// parameter, a prefill or a thinking budget (`requestRuleViolations` refuses such a body before it
// is sent). Flags the wire fixes (one cap field, no developer role, no tool-result name, no
// json_object mode) are set by this wire's probe and say so.
//
// Step 2 finds the accepted baseline: the smallest request the adapter can send, which carries its
// `thinking` field (the adapter always sends one) and no `output_config.effort`; then the baseline
// plus the effort, kept if accepted. Every later request is the baseline plus the one thing it
// probes, and a 400 or 422 is `no` only on such a request (a differential). A model that refuses
// the `thinking` field has no baseline on this wire, and steps 3 to 7 are not sent.
import {
  type CapabilityFlag,
  EFFORT_LEVELS,
  type EffortLevel,
  type EndpointCapabilities,
  type ReasoningEffort,
  type ReasoningOffSwitch,
} from '@agentic-dasher/shared';
import type { MessagesAdapter } from '../anthropic/adapter.ts';
import { MESSAGES_EFFORT, messagesThinkingAndEffort } from '../anthropic/request.ts';
import type { EndpointKey } from '../seam/key.ts';
import type { WireEndpoint, WireRequest } from '../seam/seam.ts';
import {
  ask,
  COUNT,
  cacheVerdict,
  callsOf,
  FORCED_GREETING,
  forcedVerdict,
  GET_PRICE,
  LONG_PREFIX,
  NO_BASELINE,
  NONE_QUESTION,
  noBaseline,
  noneVerdict,
  PARALLEL_QUESTION,
  PRIME_QUESTION,
  PROBE_CAPS,
  PROBE_SCHEMA,
  type ProbeStep,
  rate,
  replyOf,
  SCHEMA_QUESTION,
  STRICT_QUESTION,
  STRICT_TOOL,
  schemaVerdict,
  seenOf,
  strictVerdict,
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

export function messagesSteps(
  run: ProbeRun,
  adapter: MessagesAdapter,
  target: { readonly baseUrl: string; readonly model: string; readonly key: EndpointKey | null },
): { readonly steps: ProbeStep[]; readonly finish: () => Partial<EndpointCapabilities> } {
  let thinking: 'thinking_blocks' | 'none' | 'unknown' = 'unknown';
  /** Whether the accepted baseline carries `output_config.effort`. */
  let effortInBaseline = false;
  // Without the effort in the baseline, the endpoint is asked with no levels: no effort is sent.
  const endpoint = (caps: EndpointCapabilities, effort: boolean): WireEndpoint => ({
    ...target,
    capabilities: effort ? caps : { ...caps, effortLevels: [] },
  });
  const call = async (
    caps: EndpointCapabilities,
    asked: string,
    over: Partial<WireRequest>,
    fields: Fields = {},
    options: { readonly primary?: boolean; readonly effort?: boolean } = {},
  ): Promise<Asked> => {
    const ep = endpoint(caps, options.effort ?? effortInBaseline);
    const request = ask(run, { effort: effortFor(caps), ...over });
    // The fields every body carries besides the prompt: its thinking type, and the effort if sent.
    const sent = messagesThinkingAndEffort(request.effort, ep.capabilities);
    const carried = [
      `thinking:${String(sent.thinking.type)}`,
      ...(sent.effort === null ? [] : ['effort']),
    ];
    const also = [...carried, ...(fields.also ?? [])].filter((f) => f !== fields.probed);
    const r = await adapter.call(ep, request);
    const reply = replyOf(r);
    if (reply?.content.some((p) => p.type === 'opaque')) thinking = 'thinking_blocks';
    run.note(`POST /v1/messages: ${asked}`, r, seenOf(r), options.primary ?? false);
    const alone = run.refusedAlone(r, also);
    if (reply !== null)
      run.accept([...(fields.probed === undefined ? [] : [fields.probed]), ...also]);
    return { r, alone };
  };

  const steps: ProbeStep[] = [
    {
      // A failure of any kind here, 401 and 403 included, leaves the record's figures unknown:
      // only the chat request of step 2 decides whether the endpoint can be reached and
      // authenticated.
      name: 'model record',
      run: async (caps) => {
        const r = await adapter.getModel(endpoint(caps, true), run.limits());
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
        const fixed = { maxTokensField: 'max_tokens', supportsDeveloperRole: 'no' } as const;
        const note =
          'max_tokens is the only cap field and the system prompt is top-level (no developer role): fixed by the wire';
        // The baseline: the adapter's smallest body, its thinking field and no effort.
        const a = await call(
          caps,
          `max_tokens ${PROBE_CAPS.count}, streamed, no output_config.effort`,
          { messages: [user(COUNT)] },
          {},
          { primary: true, effort: false },
        );
        if (run.stop !== null) return { flags: {} };
        const reply = replyOf(a.r);
        if (reply === null) {
          const flags = {
            ...fixed,
            supportsUsageInStreaming: 'unknown',
            outputTokensPerSecond: null,
          } as const;
          return {
            flags,
            note: `${NO_BASELINE}; ${note}`,
            halt: noBaseline(a.r, (t) => run.keep(t)),
          };
        }
        run.acceptBaseline();
        const out = reply.usage['gen_ai.usage.output_tokens'];
        // Then the baseline plus the effort, as a real call sends it: adaptive thinking at the
        // lowest level the record lists (`low` while it lists none), kept if accepted.
        const levels = caps.effortLevels;
        let refusedEffort = false;
        if (levels === null || levels.length > 0) {
          const lowest = levels?.[0] ?? 'low';
          const b = await call(
            caps,
            `the baseline plus output_config.effort ${MESSAGES_EFFORT[lowest]}, adaptive thinking`,
            { messages: [user(COUNT)], effort: lowest },
            { probed: 'effort' },
            { effort: true },
          );
          if (replyOf(b.r) !== null) effortInBaseline = true;
          else refusedEffort = b.alone;
        }
        return {
          flags: {
            ...fixed,
            supportsUsageInStreaming: out !== null ? 'yes' : 'no',
            outputTokensPerSecond: rate(a.r),
            // Refused on a differential: the endpoint takes no effort field, so none is sent.
            ...(refusedEffort ? { effortLevels: [] } : {}),
          },
          note,
        };
      },
    },
    {
      // The two-price question, so a model that makes parallel calls shows it; one call leaves
      // that unknown (a model may simply choose one).
      name: 'tool call (auto)',
      run: async (caps) => {
        const tools = await call(
          caps,
          'two-price question, one tool, tool_choice auto',
          {
            messages: [user(PARALLEL_QUESTION)],
            tools: [GET_PRICE],
            maxOutputTokens: PROBE_CAPS.parallel,
          },
          { probed: 'tools' },
        );
        return {
          flags: {
            supportsTools: toolVerdict(tools.r, tools.alone),
            requiresToolResultName: 'no',
            supportsParallelToolCalls: (callsOf(tools.r) ?? 0) >= 2 ? 'yes' : 'unknown',
          },
          note: 'a tool_result has no name field on this wire',
        };
      },
    },
    {
      name: 'tool_choice any (forced); tool_choice none',
      run: async (caps) => {
        // Sent as a real call is: adaptive thinking at the lowest level the record lists (when the
        // baseline took the effort), with room to think before the call.
        const forced = await call(
          caps,
          'tool_choice any, a greeting, adaptive thinking at the lowest effort',
          {
            messages: [user(FORCED_GREETING)],
            tools: [GET_PRICE],
            toolChoice: { type: 'required' },
            maxOutputTokens: PROBE_CAPS.forcedThinking,
            effort: caps.effortLevels?.[0] ?? 'low',
          },
          { probed: 'tool_choice_any', also: ['tools'] },
        );
        const none = await call(
          caps,
          'tool_choice none',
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
            // A refused forced choice is a flag (no), not a failed probe.
            supportsForcedToolChoice: forcedVerdict(forced.r, forced.alone),
            supportsToolChoiceNone: noneVerdict(none.r, none.alone),
          },
        };
      },
    },
    {
      name: 'output_config.format and a strict tool with an enum',
      run: async (caps) => {
        let schema = caps.supportsJsonSchema;
        if (schema === 'unknown') {
          const asked = await call(
            caps,
            'output_config.format json_schema, a key the prompt does not name',
            {
              messages: [user(SCHEMA_QUESTION)],
              output: { rung: 'json_schema', name: 'probe_record', schema: PROBE_SCHEMA },
              maxOutputTokens: PROBE_CAPS.schema,
            },
            { probed: 'output_config.format' },
          );
          schema = schemaVerdict(asked.r, asked.alone);
        }
        const forcedOk = caps.supportsForcedToolChoice === 'yes';
        const strict = await call(
          caps,
          'one tool sent strict: true, its store an enum, a store outside it asked for',
          {
            messages: [user(STRICT_QUESTION)],
            tools: [STRICT_TOOL],
            toolChoice: forcedOk ? { type: 'required' } : { type: 'auto' },
            maxOutputTokens: PROBE_CAPS.tool,
          },
          { probed: 'strict', also: forcedOk ? ['tools', 'tool_choice_any'] : ['tools'] },
        );
        return {
          flags: {
            supportsJsonSchema: schema,
            supportsStrictMode: strictVerdict(strict.r, strict.alone),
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
            { probed: `thinking:${sw}` },
          );
        let sw: ReasoningOffSwitch = 'unknown';
        const disabled = await trial('disabled');
        if (replyOf(disabled.r) !== null) sw = 'disabled';
        else if (disabled.alone) {
          const between = await trial('between_tools');
          sw = replyOf(between.r) !== null ? 'between_tools' : between.alone ? 'none' : 'unknown';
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
            { probed: 'cache_control' },
          );
        const first = await cached('ready');
        const second = await cached('done');
        return { flags: { cachedTokensSeen: cacheVerdict(first.r, second.r) } };
      },
    },
  ];
  return { steps, finish: () => ({ thinkingFormat: thinking }) };
}
