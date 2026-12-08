// S§4.4 llm_endpoint and S§5.7: the capability record the probe fills and the UI edits, the
// endpoint's prices, and the endpoint record as the API shows it (without its key). Nothing here
// names a provider: wire-specific behaviour is a flag value the probe settles.
import { z } from 'zod';
import { distinct, Id, Timestamp } from './common.ts';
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
 * One endpoint's capabilities (S§5.7), in pi-ai's flag vocabulary plus what the Messages wire
 * adds. One record for every wire: a flag fixed by a wire (a developer role, the cap field) is
 * set by that wire's probe, not left unknown. Numbers are null until known.
 */
export const EndpointCapabilities = z.strictObject({
  /** When the probe last ran; null for a record never probed. */
  probedAt: Timestamp.nullable(),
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
  // Step 6: reasoning can be switched off; otherwise the lowest of `effortLevels` is the floor.
  supportsReasoningOff: CapabilityFlag,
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
});
export type EndpointCapabilities = z.infer<typeof EndpointCapabilities>;

/** The record before any probe: every flag unknown, every number null. */
export const UNKNOWN_CAPABILITIES: EndpointCapabilities = {
  probedAt: null,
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
  effortLevels: null,
  cachedTokensSeen: 'unknown',
};

const nanosPerMTok = z.int().nonnegative().nullable();

/**
 * One rate card: integer nano-units of the prices' currency per million tokens. A null price is
 * missing, never zero: a cost that needs it is unknown (S§5.7).
 */
export const EndpointPriceCard = z.strictObject({
  /** Uncached input: the normalised input minus cache reads and cache writes. */
  inputNanosPerMTok: nanosPerMTok,
  /** Output, reasoning included. */
  outputNanosPerMTok: nanosPerMTok,
  cacheReadNanosPerMTok: nanosPerMTok,
  cacheWriteNanosPerMTok: nanosPerMTok,
});
export type EndpointPriceCard = z.infer<typeof EndpointPriceCard>;

/**
 * An endpoint's settings prices (S§4.4): the standard card and an optional second card used when
 * the prompt (the normalised input, cached tokens included) is above a token count. The currency
 * is the endpoint's billing currency; a provider-reported cost is read in it too.
 */
export const EndpointPrices = z.strictObject({
  currency: MinorUnitCurrency,
  standard: EndpointPriceCard,
  longPrompt: z
    .strictObject({ aboveInputTokens: z.int().positive(), card: EndpointPriceCard })
    .nullable(),
});
export type EndpointPrices = z.infer<typeof EndpointPrices>;

/** An http(s) base URL with no user-info, query or fragment (`https://host/v1`). */
export const EndpointBaseUrl = z
  .url({ protocol: /^https?$/ })
  .max(2000)
  .regex(/^https?:\/\/[^/@?#\s]+(?:\/[^?#\s]*)?$/, 'no user-info, query or fragment');

/**
 * An LLM endpoint as the API and the UI see it (S§4.4 llm_endpoint). The key is stored encrypted
 * and never leaves the server: this record says only whether there is one.
 */
export const LlmEndpoint = z.strictObject({
  id: Id,
  wire: LlmWire,
  baseUrl: EndpointBaseUrl,
  model: z.string().min(1).max(200),
  role: LlmEndpointRole,
  hasKey: z.boolean(),
  capabilities: EndpointCapabilities,
  prices: EndpointPrices,
});
export type LlmEndpoint = z.infer<typeof LlmEndpoint>;
