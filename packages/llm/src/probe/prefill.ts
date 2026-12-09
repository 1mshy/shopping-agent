// The prefill of context sizes and prices from public model lists (owner decision 6, S§9: allowed,
// opt-out). It reads models.dev's catalogue or OpenRouter's public model list, never with a key:
// no function here is given one, and every request goes through the Chat Completions adapter's
// side-door transport with `key: null`, so it follows the same rules (fixed path on a fixed origin,
// no redirect, bounded body, deadline and signal). A failure of any kind means no prefill. What the
// endpoint itself reports always wins; the probe marks a prefilled value as such.
//
// Which list is asked depends on the wire and the base URL's host only, never on the model's name:
// the Messages wire → models.dev's `anthropic` provider; `api.openai.com` → models.dev's `openai`
// provider; `openrouter.ai` → OpenRouter's public list (its own `/models` record is read with the
// key by step 1; this read never sends it). Any other host (a self-hosted server) gets no prefill:
// a public figure says nothing about a local server's context or price.
import {
  type EndpointPriceCard,
  type EndpointPrices,
  type LlmWire,
  UNKNOWN_CAPABILITIES,
} from '@agentic-dasher/shared';
import { ChatCompletionsAdapter, type JsonResult } from '../chat-completions/adapter.ts';
import { nanosFromDecimal } from '../cost/cost.ts';
import { capped, type ProbeExchange, type ProbeFetch } from './run.ts';

export type PrefillSource = 'models.dev' | 'openrouter';

export interface Prefill {
  readonly source: PrefillSource;
  readonly contextLength: number | null;
  readonly maxOutputTokens: number | null;
  readonly prices: EndpointPrices | null;
}

export const PREFILL_MS = 5_000;
/** The catalogues are a few megabytes; more than this is refused unread. */
const MAX_CATALOGUE_BYTES = 32 * 1024 * 1024;

type Obj = Record<string, unknown>;
const obj = (v: unknown): Obj =>
  typeof v === 'object' && v !== null && !Array.isArray(v) ? (v as Obj) : {};
const count = (v: unknown): number | null => {
  const n = typeof v === 'string' && /^[0-9]{1,15}$/.test(v) ? Number(v) : v;
  return typeof n === 'number' && Number.isSafeInteger(n) && n > 0 ? n : null;
};

/**
 * A price as decimal text in integer nano-units per million tokens, read exactly (never through a
 * float) and rounded up past the last nano-unit: `per: 'million'` for a price per million tokens
 * (models.dev, `0.10` → 100,000,000), `per: 'token'` for a price per token (OpenRouter,
 * `0.0000001` → 100,000,000). Null for anything that is not a non-negative decimal.
 */
export function nanosPerMillionTokens(text: string, per: 'token' | 'million'): number | null {
  const m = /^([0-9]+)(?:\.([0-9]+))?(?:[eE]([+-]?[0-9]{1,3}))?$/.exec(text.trim());
  if (m === null) return null;
  const exponent = Number(m[3] ?? '0') + (per === 'token' ? 6 : 0);
  return nanosFromDecimal(`${m[1]}${m[2] === undefined ? '' : `.${m[2]}`}e${exponent}`);
}

/** Every number as its source text (the body's own digits), so no price passes through a float. */
function parseKeepingDigits(text: string): unknown {
  return JSON.parse(text, (_key, v: unknown, ctx?: { source?: string }) =>
    typeof v === 'number' ? (ctx?.source ?? String(v)) : v,
  );
}

const price = (v: unknown, per: 'token' | 'million'): number | null =>
  typeof v === 'string' ? nanosPerMillionTokens(v, per) : null;

function card(c: Obj, per: 'token' | 'million', names: readonly string[]): EndpointPriceCard {
  const [input = '', output = '', read = '', write = ''] = names;
  return {
    inputNanosPerMTok: price(c[input], per),
    outputNanosPerMTok: price(c[output], per),
    cacheReadNanosPerMTok: price(c[read], per),
    cacheWriteNanosPerMTok: price(c[write], per),
  };
}

const whole = (c: EndpointPriceCard) => Object.values(c).every((p) => p !== null);

/**
 * Prices in the ledger's form (USD). A second card stands only whole and beside a whole first one
 * (S§4.4); models.dev names it `context_over_<N>k`, priced above N thousand prompt tokens.
 */
function pricesOf(
  c: Obj,
  per: 'token' | 'million',
  names: readonly string[],
): EndpointPrices | null {
  const standard = card(c, per, names);
  if (Object.values(standard).every((p) => p === null)) return null;
  let longPrompt: EndpointPrices['longPrompt'] = null;
  const over = Object.keys(c)
    .map((k) => /^context_over_([0-9]{1,6})k$/.exec(k))
    .filter((m) => m !== null)
    .sort((a, b) => Number(a[1]) - Number(b[1]))[0];
  if (over !== undefined && whole(standard)) {
    const second = card(obj(c[over[0]]), per, names);
    if (whole(second) && Number(over[1]) > 0) {
      longPrompt = {
        aboveInputTokens: Number(over[1]) * 1000,
        card: second as { [K in keyof EndpointPriceCard]: number },
      };
    }
  }
  return { currency: 'USD', standard, longPrompt };
}

const MODELS_DEV = ['input', 'output', 'cache_read', 'cache_write'] as const;
/** OpenRouter's per-token price names (its public model list, `pricing`). */
export const PER_TOKEN_PRICE_NAMES = [
  'prompt',
  'completion',
  'input_cache_read',
  'input_cache_write',
];

/** Prices from a per-token `pricing` record (OpenRouter's), as step 1 reads it from the endpoint. */
export const perTokenPrices = (pricing: unknown): EndpointPrices | null =>
  pricesOf(obj(pricing), 'token', PER_TOKEN_PRICE_NAMES);

/** Where the prefill looks for an endpoint, or null for none. */
function catalogueFor(
  wire: LlmWire,
  baseUrl: string,
): { base: string; path: string; provider: string | null } | null {
  let host: string;
  try {
    host = new URL(baseUrl).hostname.toLowerCase().replace(/\.+$/, '');
  } catch {
    return null;
  }
  if (wire === 'anthropic_messages')
    return { base: 'https://models.dev', path: '/api.json', provider: 'anthropic' };
  if (wire !== 'chat_completions') return null;
  if (host === 'api.openai.com')
    return { base: 'https://models.dev', path: '/api.json', provider: 'openai' };
  if (host === 'openrouter.ai')
    return { base: 'https://openrouter.ai/api/v1', path: '/models', provider: null };
  return null;
}

/** Reads one catalogue and finds the model in it: exactly its id, nothing fuzzy. */
export async function prefillFromCatalogues(
  target: { readonly wire: LlmWire; readonly baseUrl: string; readonly model: string },
  options: { readonly fetch: ProbeFetch; readonly signal: AbortSignal; readonly ms?: number },
): Promise<{
  readonly prefill: Prefill | null;
  readonly exchanges: readonly ProbeExchange[];
  readonly requests: number;
}> {
  const where = catalogueFor(target.wire, target.baseUrl);
  if (where === null) return { prefill: null, exchanges: [], requests: 0 };
  let status: number | null = null;
  let requests = 0;
  const adapter = new ChatCompletionsAdapter({
    fetch: async (input, init) => {
      requests += 1;
      const response = await options.fetch(input, init);
      status = response.status;
      return response;
    },
  });
  const endpoint = {
    baseUrl: where.base,
    model: target.model,
    key: null,
    capabilities: UNKNOWN_CAPABILITIES,
  };
  const result: JsonResult = await adapter.fetchJson(endpoint, {
    path: where.path,
    from: 'base',
    signal: options.signal,
    deadlineAt: Date.now() + (options.ms ?? PREFILL_MS),
    maxBytes: MAX_CATALOGUE_BYTES,
    parse: parseKeepingDigits,
  });
  let prefill: Prefill | null = null;
  if (result.ok) prefill = find(where.provider, target.model, result.value);
  const exchange: ProbeExchange = {
    asked: `GET ${where.base}${where.path} (no key)`,
    status: result.ok ? status : result.failure.status,
    outcome: result.ok ? 'reply' : result.failure.kind,
    seen: { found: prefill !== null },
    message: result.ok
      ? null
      : result.failure.message === null
        ? null
        : capped(result.failure.message),
  };
  return { prefill, exchanges: [exchange], requests };
}

function find(provider: string | null, model: string, parsed: unknown): Prefill | null {
  if (provider === null) {
    const list = obj(parsed).data;
    const item = Array.isArray(list) ? list.map(obj).find((m) => m.id === model) : undefined;
    if (item === undefined) return null;
    return {
      source: 'openrouter',
      contextLength: count(item.context_length),
      maxOutputTokens: count(obj(item.top_provider).max_completion_tokens),
      prices: pricesOf(obj(item.pricing), 'token', PER_TOKEN_PRICE_NAMES),
    };
  }
  const item = obj(obj(obj(obj(parsed)[provider]).models)[model]);
  if (Object.keys(item).length === 0) return null;
  const limit = obj(item.limit);
  return {
    source: 'models.dev',
    contextLength: count(limit.context),
    maxOutputTokens: count(limit.output),
    prices: pricesOf(obj(item.cost), 'million', MODELS_DEV),
  };
}
