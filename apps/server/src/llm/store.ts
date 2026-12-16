// The llm_endpoint row (S§4.4, migration 0010) as the endpoint service reads and writes it: the
// request schemas the routes validate with, the row's view (never its key), the key at rest, and
// the adapter built for a row. Shared by the service (service.ts) and the health job (health.ts).
import { type Database, schema } from '@agentic-dasher/db';
import {
  ChatCompletionsAdapter,
  chatCompletionsBaseUrlProblem,
  EndpointKey,
  MessagesAdapter,
  type ProbeFetch,
  probeBaseUrlProblem,
  type WireAdapter,
} from '@agentic-dasher/llm';
import {
  EndpointBaseUrl,
  EndpointCapabilities,
  EndpointPrices,
  type LlmEndpoint,
  LlmEndpointRole,
  UNKNOWN_CAPABILITIES,
} from '@agentic-dasher/shared';
import { eq } from 'drizzle-orm';
import { z } from 'zod';
import { hostAllowed } from '../auth/host.ts';
import type { SecretBox } from '../secrets/index.ts';

export type Row = typeof schema.llmEndpoint.$inferSelect;
export const T = schema.llmEndpoint;

/** The wires an endpoint can be saved on: those with an adapter (S§5.7; no Responses adapter yet). */
export const SERVED_WIRES = ['chat_completions', 'anthropic_messages'] as const;
export type ServedWire = (typeof SERVED_WIRES)[number];
/** The Messages wire's base URL when none is given: the official API (S§5.12 "Anthropic (Claude)"). */
export const MESSAGES_BASE_URL = 'https://api.anthropic.com/v1';

/** A refusal of the endpoint service. Its message and fields never carry a submitted value. */
export class LlmError extends Error {
  override name = 'LlmError';
  /** `refused`: the endpoint refused the key; `unavailable`: it could not be asked. */
  readonly code: 'invalid' | 'not_found' | 'conflict' | 'refused' | 'unavailable';
  readonly fields: readonly string[];
  constructor(code: LlmError['code'], message: string, fields: readonly string[] = []) {
    super(message);
    this.code = code;
    this.fields = fields;
  }
}

/** One line: no control character, no line or paragraph separator, no space at either end. */
const oneLine = (max: number) =>
  z
    .string()
    .min(1)
    .max(max)
    .regex(/^[^\p{Cc}\u2028\u2029]+$/u)
    .refine((s) => s.trim() === s);
/**
 * Refusal of a key under KEY_MIN characters. Run records and log lines are scrubbed of the key by
 * string matching, and a short dummy key (`none`, `test`) would blank ordinary words in them.
 */
export const KEY_TOO_SHORT =
  'a key has at least 8 characters: leave the key empty for a server that needs none';
export const KEY_MIN = 8;
/** A key as a header carries it: printable ASCII, no space at either end, 8 to 1,000 characters. */
const Key = z
  .string()
  .min(KEY_MIN, KEY_TOO_SHORT)
  .max(1000)
  .regex(/^[\x21-\x7e](?:[\x20-\x7e]*[\x21-\x7e])?$/);
const fields = { name: oneLine(100), model: oneLine(200), role: LlmEndpointRole };

export const CreateInput = z.strictObject({
  ...fields,
  wire: z.string(),
  baseUrl: z.string().max(2000).optional(),
  key: Key.optional(),
  /** Enable it once the probe passes (default); false saves it switched off. */
  enable: z.boolean().default(true),
  /** Switch off the endpoint now serving the role, in the same transaction. */
  replace: z.boolean().default(false),
});
export const UpdateInput = z.strictObject({
  name: fields.name.optional(),
  model: fields.model.optional(),
  role: fields.role.optional(),
  wire: z.string().optional(),
  baseUrl: z.string().max(2000).optional(),
  /** A new key; null removes it. Omitted: the stored key is kept (unless the host changes). */
  key: Key.nullable().optional(),
  replace: z.boolean().default(false),
});
export const EnableInput = z.strictObject({ replace: z.boolean().default(false) });
export const RecordInput = z
  .strictObject({
    capabilities: EndpointCapabilities.optional(),
    prices: EndpointPrices.nullable().optional(),
  })
  .refine((v) => v.capabilities !== undefined || v.prices !== undefined, 'nothing to edit');
export const ModelsInput = z.strictObject({ key: Key });

/** Parses a request body; a refusal names the failing paths only. */
export function parse<S extends z.ZodType>(s: S, input: unknown): z.output<S> {
  const r = s.safeParse(input);
  if (r.success) return r.data;
  const paths = [...new Set(r.error.issues.map((i) => i.path.map(String).join('.')))];
  const short = r.error.issues.some((i) => i.message === KEY_TOO_SHORT);
  throw new LlmError('invalid', short ? KEY_TOO_SHORT : 'the request is not valid', paths);
}

/**
 * The wire and base URL checks of a save (S§5.7, S§5.15): the probe's own check, the record's form,
 * the Chat Completions wire's refusals (Anthropic's compatibility endpoint), and a key sent over
 * plain http only to a local address or name (the names S§5.13 answers for), never across the
 * internet in clear.
 */
export function checkTarget(wire: string, baseUrl: string, hasKey: boolean): ServedWire {
  if (wire === 'responses') {
    throw new LlmError('invalid', 'the Responses wire has no adapter yet', ['wire']);
  }
  if (!(SERVED_WIRES as readonly string[]).includes(wire)) {
    throw new LlmError('invalid', 'unknown wire', ['wire']);
  }
  const problem =
    probeBaseUrlProblem(baseUrl) ??
    (EndpointBaseUrl.safeParse(baseUrl).success ? null : 'the base URL is not an http(s) URL') ??
    (wire === 'chat_completions' ? chatCompletionsBaseUrlProblem(baseUrl) : null);
  if (problem !== null) throw new LlmError('invalid', problem, ['baseUrl']);
  if (wire === 'anthropic_messages' && !hasKey) {
    throw new LlmError('invalid', 'the Messages wire needs a key', ['key']);
  }
  const url = new URL(baseUrl);
  if (hasKey && url.protocol === 'http:' && !hostAllowed(url.host, [])) {
    const message = 'a key goes over plain http only to a local address or name: use https';
    throw new LlmError('invalid', message, ['key']);
  }
  return wire as ServedWire;
}

/**
 * The key's SecretBox context: the row, its creation instant (a reused id is another endpoint),
 * its wire and its base URL. A ciphertext copied to another row, or a row edited to another host
 * outside the service, does not decrypt, so the key can only reach the host it was entered for.
 */
export function keyContext(row: Pick<Row, 'id' | 'createdAt' | 'wire' | 'baseUrl'>): string {
  return `llm_endpoint:${row.id}:${row.createdAt}:${row.wire}:${row.baseUrl}`;
}

export type KeyState = 'none' | 'set' | 'unreadable';

/** The stored key, opaque; `unreadable` when it does not decrypt (a changed master key). */
export function readKey(secrets: SecretBox, row: Row): EndpointKey | null | 'unreadable' {
  if (row.authEnc === null) return null;
  try {
    return new EndpointKey(secrets.decryptString(row.authEnc, keyContext(row)));
  } catch {
    return 'unreadable';
  }
}

export function adapterFor(wire: string | null, fetch: ProbeFetch | undefined): WireAdapter {
  return wire === 'anthropic_messages'
    ? new MessagesAdapter(fetch === undefined ? {} : { fetch })
    : new ChatCompletionsAdapter(fetch === undefined ? {} : { fetch });
}

export function capabilitiesOf(row: Row): EndpointCapabilities {
  const parsed = EndpointCapabilities.safeParse(row.capabilities);
  return parsed.success ? parsed.data : UNKNOWN_CAPABILITIES;
}

export function pricesOf(row: Row): EndpointPrices | null {
  if (row.priceCurrency === null) return null;
  const card = (...[i, o, r, w]: (number | null)[]) => ({
    inputNanosPerMTok: i ?? null,
    outputNanosPerMTok: o ?? null,
    cacheReadNanosPerMTok: r ?? null,
    cacheWriteNanosPerMTok: w ?? null,
  });
  const parsed = EndpointPrices.safeParse({
    currency: row.priceCurrency,
    standard: card(
      row.inputPriceNanosPerMtok,
      row.outputPriceNanosPerMtok,
      row.cacheReadPriceNanosPerMtok,
      row.cacheWritePriceNanosPerMtok,
    ),
    longPrompt:
      row.tier2ThresholdTokens === null
        ? null
        : {
            aboveInputTokens: row.tier2ThresholdTokens,
            card: card(
              row.tier2InputPriceNanosPerMtok,
              row.tier2OutputPriceNanosPerMtok,
              row.tier2CacheReadPriceNanosPerMtok,
              row.tier2CacheWritePriceNanosPerMtok,
            ),
          },
  });
  return parsed.success ? parsed.data : null;
}

/** The columns of a price record (null clears them all). */
export function priceColumns(p: EndpointPrices | null) {
  const s = p?.standard;
  const l = p?.longPrompt ?? null;
  return {
    priceCurrency: p?.currency ?? null,
    inputPriceNanosPerMtok: s?.inputNanosPerMTok ?? null,
    outputPriceNanosPerMtok: s?.outputNanosPerMTok ?? null,
    cacheReadPriceNanosPerMtok: s?.cacheReadNanosPerMTok ?? null,
    cacheWritePriceNanosPerMtok: s?.cacheWriteNanosPerMTok ?? null,
    tier2ThresholdTokens: l?.aboveInputTokens ?? null,
    tier2InputPriceNanosPerMtok: l?.card.inputNanosPerMTok ?? null,
    tier2OutputPriceNanosPerMtok: l?.card.outputNanosPerMTok ?? null,
    tier2CacheReadPriceNanosPerMtok: l?.card.cacheReadNanosPerMTok ?? null,
    tier2CacheWritePriceNanosPerMtok: l?.card.cacheWriteNanosPerMTok ?? null,
  };
}

/** The breaker columns of an endpoint pointed somewhere new: closed, no failure. */
export const BREAKER_RESET = {
  consecutiveFailures: 0,
  lastFailureAt: null,
  breakerOpenUntil: null,
};

/** An endpoint as the API shows it: the shared record and the key's state, never the key. */
export type EndpointView = LlmEndpoint & { readonly keyState: KeyState };

export function viewOf(row: Row, secrets: SecretBox): EndpointView {
  const key = readKey(secrets, row);
  return {
    id: row.id,
    name: row.name ?? `endpoint ${row.id}`,
    wire: row.wire ?? 'chat_completions',
    baseUrl: row.baseUrl,
    model: row.modelId,
    role: row.role,
    hasKey: row.authEnc !== null,
    createdAt: row.createdAt ?? '',
    updatedAt: row.updatedAt ?? '',
    disabledAt: row.disabledAt,
    capabilities: capabilitiesOf(row),
    capabilitiesProbedAt: row.capabilitiesProbedAt,
    prices: pricesOf(row),
    consecutiveFailures: row.consecutiveFailures ?? 0,
    lastFailureAt: row.lastFailureAt,
    breakerOpenUntil: row.breakerOpenUntil,
    keyState: key === null ? 'none' : key === 'unreadable' ? 'unreadable' : 'set',
  };
}

export function rowById(db: Database, id: number): Row | undefined {
  return db.orm.select().from(T).where(eq(T.id, id)).get();
}

/** The ISO instant of the S§4 timestamp form. */
export const iso = (ms: number) => new Date(Math.floor(ms)).toISOString();
