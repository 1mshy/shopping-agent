// S§4.4 llm_endpoint and S§5.7: the capability record the probe fills and the UI edits, the
// endpoint's prices, and the endpoint record as the API shows it (without its key). Nothing here
// names a provider: wire-specific behaviour is a flag value the probe settles.
import { z } from 'zod';
import { distinct, Id, notBefore, Timestamp } from './common.ts';
import { MinorUnitCurrency } from './currency.ts';
import { LlmEndpointRole, LlmWire } from './vocab.ts';

/** A capability the probe settles. `unknown` until it has: never read as `no` (S§2.10). */
export const CAPABILITY_FLAG_VALUES = ['yes', 'no', 'unknown'] as const;
export const CapabilityFlag = z.enum(CAPABILITY_FLAG_VALUES);
export type CapabilityFlag = z.infer<typeof CapabilityFlag>;

/**
 * The neutral reasoning-effort levels, lowest first. Each adapter maps them to its wire (an
 * effort field, a thinking switch); an endpoint lists the ones it accepts in `effortLevels`.
 */
export const EFFORT_LEVELS = ['minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const;
export const EffortLevel = z.enum(EFFORT_LEVELS);
export type EffortLevel = z.infer<typeof EffortLevel>;

/** A level's place in EFFORT_LEVELS: 0 is the lowest. */
export function effortRank(level: EffortLevel): number {
  return EFFORT_LEVELS.indexOf(level);
}

/** The effort a request asks for: a level, or `off` (no reasoning where it can be switched off). */
export const REASONING_EFFORTS = ['off', ...EFFORT_LEVELS] as const;
export const ReasoningEffort = z.enum(REASONING_EFFORTS);
export type ReasoningEffort = z.infer<typeof ReasoningEffort>;

/** Probe step 2: the field that caps output. */
export const MAX_TOKENS_FIELDS = ['max_completion_tokens', 'max_tokens', 'unknown'] as const;
export const MaxTokensField = z.enum(MAX_TOKENS_FIELDS);
export type MaxTokensField = z.infer<typeof MaxTokensField>;

/**
 * Probe step 2: where reasoning arrives (S§5.7): a `reasoning` or `reasoning_content` field,
 * `<think>` tags in the text, typed thinking blocks, or none seen.
 */
export const THINKING_FORMATS = [
  'none',
  'reasoning',
  'reasoning_content',
  'think_tags',
  'thinking_blocks',
  'unknown',
] as const;
export const ThinkingFormat = z.enum(THINKING_FORMATS);
export type ThinkingFormat = z.infer<typeof ThinkingFormat>;

/**
 * How reasoning is switched off (probe step 6): `disabled` switches it off for the whole call,
 * `between_tools` only between tool calls (models without a full switch), `none` means it cannot
 * be switched off, `unknown` until probed.
 */
export const REASONING_OFF_SWITCHES = ['disabled', 'between_tools', 'none', 'unknown'] as const;
export const ReasoningOffSwitch = z.enum(REASONING_OFF_SWITCHES);
export type ReasoningOffSwitch = z.infer<typeof ReasoningOffSwitch>;

const OFF_SWITCH_FLAG: { readonly [K in ReasoningOffSwitch]: CapabilityFlag } = {
  disabled: 'yes',
  between_tools: 'yes',
  none: 'no',
  unknown: 'unknown',
};

/**
 * One endpoint's capabilities (S§5.7), in pi-ai's flag vocabulary plus what the Messages wire
 * adds. One record for every wire: a flag fixed by a wire (a developer role, the cap field) is
 * set by that wire's probe, not left unknown. Numbers are null until known. When the probe last
 * ran is the endpoint's `capabilitiesProbedAt`, as in the database.
 */
export const EndpointCapabilities = z
  .strictObject({
    // Step 1: model list, side doors or the model record.
    contextLength: z.int().positive().nullable(),
    maxOutputTokens: z.int().positive().nullable(),
    // Step 2: streamed completion.
    maxTokensField: MaxTokensField,
    supportsDeveloperRole: CapabilityFlag,
    supportsUsageInStreaming: CapabilityFlag,
    thinkingFormat: ThinkingFormat,
    outputTokensPerSecond: z.number().positive().finite().nullable(),
    // Step 3: tool call (auto).
    supportsTools: CapabilityFlag,
    requiresToolResultName: CapabilityFlag,
    // Step 4, and the forced finish: a forced tool choice (required, any or one named tool),
    // parallel calls, and tool choice none.
    supportsForcedToolChoice: CapabilityFlag,
    supportsParallelToolCalls: CapabilityFlag,
    supportsToolChoiceNone: CapabilityFlag,
    // Step 5: the structured-output rungs (S§5.7 ladder).
    supportsJsonSchema: CapabilityFlag,
    supportsStrictMode: CapabilityFlag,
    supportsJsonObject: CapabilityFlag,
    // Step 6: reasoning can be switched off, and how; otherwise the lowest of `effortLevels` is
    // the floor. `supportsReasoningOff` is yes exactly for `disabled` and `between_tools`.
    supportsReasoningOff: CapabilityFlag,
    reasoningOffSwitch: ReasoningOffSwitch,
    /** The levels the endpoint accepts, lowest first; null while unknown, empty for none. */
    effortLevels: distinct(EffortLevel, EFFORT_LEVELS.length)
      .refine(
        (levels) =>
          levels.map(effortRank).every((rank, i, ranks) => i === 0 || (ranks[i - 1] ?? -1) < rank),
        'effort levels are listed lowest first',
      )
      .nullable(),
    // Step 7: cached tokens reported on a repeated prefix.
    cachedTokensSeen: CapabilityFlag,
  })
  .superRefine((c, ctx) => {
    if (OFF_SWITCH_FLAG[c.reasoningOffSwitch] !== c.supportsReasoningOff) {
      const message = 'the off switch agrees with supportsReasoningOff';
      ctx.addIssue({ code: 'custom', path: ['reasoningOffSwitch'], message });
    }
  });
export type EndpointCapabilities = z.infer<typeof EndpointCapabilities>;

/** The record before any probe: every flag unknown, every number null. */
export const UNKNOWN_CAPABILITIES: EndpointCapabilities = {
  contextLength: null,
  maxOutputTokens: null,
  maxTokensField: 'unknown',
  supportsDeveloperRole: 'unknown',
  supportsUsageInStreaming: 'unknown',
  thinkingFormat: 'unknown',
  outputTokensPerSecond: null,
  supportsTools: 'unknown',
  requiresToolResultName: 'unknown',
  supportsForcedToolChoice: 'unknown',
  supportsParallelToolCalls: 'unknown',
  supportsToolChoiceNone: 'unknown',
  supportsJsonSchema: 'unknown',
  supportsStrictMode: 'unknown',
  supportsJsonObject: 'unknown',
  supportsReasoningOff: 'unknown',
  reasoningOffSwitch: 'unknown',
  effortLevels: null,
  cachedTokensSeen: 'unknown',
};

const MAX_SAFE = Number.MAX_SAFE_INTEGER;
const price = z.int().min(0).max(MAX_SAFE);

/**
 * One rate card: integer nano-units of the prices' currency per million tokens. A null price is
 * missing, never zero (a free component is 0): a cost that needs it is unknown (S§5.7). A card
 * must price cache writes wherever the provider bills them: an unreported cache-write count
 * beside a cache-write price makes the cost unknown, and one beside no price is taken as none.
 */
export const EndpointPriceCard = z.strictObject({
  /** Uncached input: the normalised input minus cache reads and cache writes. */
  inputNanosPerMTok: price.nullable(),
  /** Output, reasoning included. */
  outputNanosPerMTok: price.nullable(),
  cacheReadNanosPerMTok: price.nullable(),
  cacheWriteNanosPerMTok: price.nullable(),
});
export type EndpointPriceCard = z.infer<typeof EndpointPriceCard>;

/** A card with all four prices, as the second card must be (migration 0010). */
const WholePriceCard = z.strictObject({
  inputNanosPerMTok: price,
  outputNanosPerMTok: price,
  cacheReadNanosPerMTok: price,
  cacheWriteNanosPerMTok: price,
});

/**
 * An endpoint's settings prices (S§4.4): the standard card and an optional second card used when
 * the prompt (the normalised input, cached tokens included) is above a token count. The currency
 * is the endpoint's billing currency; a provider-reported cost is read in it too, so it may stand
 * with no price at all. The second card is whole, and only beside a whole first card.
 */
export const EndpointPrices = z
  .strictObject({
    currency: MinorUnitCurrency,
    standard: EndpointPriceCard,
    longPrompt: z
      .strictObject({ aboveInputTokens: z.int().positive().max(MAX_SAFE), card: WholePriceCard })
      .nullable(),
  })
  .superRefine((p, ctx) => {
    if (p.longPrompt !== null && Object.values(p.standard).some((v) => v === null)) {
      const message = 'a second card stands only beside a whole first card';
      ctx.addIssue({ code: 'custom', path: ['longPrompt'], message });
    }
  });
export type EndpointPrices = z.infer<typeof EndpointPrices>;

/**
 * Where a figure of an endpoint's record came from: the endpoint itself, a public model list
 * (the probe's prefill, owner decision 6), or the person who set it by hand.
 */
export const ENDPOINT_FIGURE_SOURCES = ['endpoint', 'models.dev', 'openrouter', 'person'] as const;
export const EndpointFigureSource = z.enum(ENDPOINT_FIGURE_SOURCES);
export type EndpointFigureSource = z.infer<typeof EndpointFigureSource>;

/** Why a capability probe failed as a whole (packages/llm `ProbeFailureReason`). */
const PROBE_FAILURE_REASONS = [
  'unreachable',
  'unauthenticated',
  'refused',
  'invalid_base_url',
  'not_found',
  'unavailable',
  'aborted',
] as const;
export const EndpointProbeFailure = z.enum(PROBE_FAILURE_REASONS);

/**
 * What an endpoint's record cannot say in its columns (migration 0013 `record_meta_json`, S§5.7
 * "Endpoint service"). Null on a row written before 0013, or one that does not parse: nothing is
 * known. Prices marked incomplete (a list stated a price the record cannot hold) are shown with
 * their note and never used to price a call until the person confirms or corrects them.
 */
export const EndpointRecordMeta = z.strictObject({
  sources: z.strictObject({
    contextLength: EndpointFigureSource.nullable(),
    maxOutputTokens: EndpointFigureSource.nullable(),
    prices: EndpointFigureSource.nullable(),
  }),
  prices: z.strictObject({ incomplete: z.boolean(), note: z.string().max(1000).nullable() }),
  /** Whether the capabilities or the prices were last set by the person. */
  editedByHand: z.strictObject({ capabilities: z.boolean(), prices: z.boolean() }),
  lastProbe: z
    .discriminatedUnion('ok', [
      z.strictObject({ ok: z.literal(true), at: Timestamp }),
      z.strictObject({ ok: z.literal(false), at: Timestamp, reason: EndpointProbeFailure }),
    ])
    .nullable(),
});
export type EndpointRecordMeta = z.infer<typeof EndpointRecordMeta>;

/** An http(s) base URL with no user-info, query or fragment (`https://host/v1`). */
export const EndpointBaseUrl = z
  .url({ protocol: /^https?$/ })
  .max(2000)
  .regex(/^https?:\/\/[^/@?#\s]+(?:\/[^?#\s]*)?$/, 'no user-info, query or fragment');

/**
 * An LLM endpoint as the API and the UI see it (S§4.4 llm_endpoint, migration 0010). The key is
 * stored encrypted and never leaves the server: this record says only whether there is one. An
 * endpoint with neither a currency nor a price has `prices: null`; one never probed has
 * UNKNOWN_CAPABILITIES and no `capabilitiesProbedAt`. The breaker state is the harness's
 * (S§5.7 "Reliability"), shown here.
 *
 * This schema is deliberately stricter than migration 0010 (a non-empty `model`, a `name` of at
 * most 100 characters, a currency from the ISO list with minor units, the wire and role
 * vocabularies): the API boundary enforces these, not SQL.
 */
export const LlmEndpoint = z
  .strictObject({
    id: Id,
    name: z.string().min(1).max(100),
    wire: LlmWire,
    baseUrl: EndpointBaseUrl,
    model: z.string().min(1).max(200),
    role: LlmEndpointRole,
    hasKey: z.boolean(),
    createdAt: Timestamp,
    updatedAt: Timestamp,
    /** Switched off while set; its role is then free for another endpoint. */
    disabledAt: Timestamp.nullable(),
    capabilities: EndpointCapabilities,
    capabilitiesProbedAt: Timestamp.nullable(),
    prices: EndpointPrices.nullable(),
    /** Failed calls since the last success (a refusal is not a failure). */
    consecutiveFailures: z.int().min(0).max(MAX_SAFE),
    lastFailureAt: Timestamp.nullable(),
    /** Set while the breaker is open; calls wait until then. */
    breakerOpenUntil: Timestamp.nullable(),
  })
  .superRefine((e, ctx) => {
    const issue = (path: string, message: string) =>
      ctx.addIssue({ code: 'custom', path: [path], message });
    if (!notBefore(e.createdAt, e.updatedAt)) issue('updatedAt', 'updated no earlier than created');
    if (e.disabledAt !== null && !notBefore(e.createdAt, e.disabledAt)) {
      issue('disabledAt', 'disabled no earlier than created');
    }
    if (e.consecutiveFailures > 0 && e.lastFailureAt === null) {
      issue('lastFailureAt', 'a failure count needs the time of the last failure');
    }
    if (e.breakerOpenUntil !== null) {
      const after =
        e.lastFailureAt !== null && Date.parse(e.breakerOpenUntil) > Date.parse(e.lastFailureAt);
      if (e.consecutiveFailures < 1 || !after) {
        issue('breakerOpenUntil', 'an open breaker follows a failure and ends after it');
      }
    }
  });
export type LlmEndpoint = z.infer<typeof LlmEndpoint>;
