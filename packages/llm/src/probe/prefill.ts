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
  /**
   * Present when the list states a price `prices` does not hold: a long-prompt card it could not
   * read as exactly one whole card (`longPrompt` is then null, the first card kept), or a tier
   * of another kind. In words, capped; the prefill's exchange shows it as `seen.priceNote`.
   */
  readonly priceNote?: string;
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

type WholeCard = { [K in keyof EndpointPriceCard]: number };
type LongPrompt = NonNullable<EndpointPrices['longPrompt']>;

/**
 * The most any price read from a list or the endpoint may be: USD 10,000 per million tokens, in
 * nano-units, some sixteen times the dearest price any public list showed (USD 600 per million
 * output tokens). A larger figure is a list's error, not a price: it is taken as unknown.
 */
const MAX_PRICE_NANOS = 10_000 * 1_000_000_000;

/** A second card with all four prices, each a usable one, or why it is not. */
function wholeCard(c: Obj, per: 'token' | 'million', names: readonly string[]): WholeCard | string {
  const read = card(c, per, names);
  const fields = Object.keys(read) as (keyof EndpointPriceCard)[];
  for (const [i, field] of fields.entries()) {
    const p = read[field];
    const name = names[i] ?? field;
    if (p === null) return `no usable ${name} price (missing, negative or not a decimal)`;
    if (p > MAX_PRICE_NANOS) return `a ${name} price above USD 10,000 per million tokens`;
  }
  return read as WholeCard;
}

/** Equal for two cards of the same size and prices (`card` writes the prices in one order). */
const cardKey = (c: LongPrompt) => [c.aboveInputTokens, ...Object.values(c.card)].join(' ');

/**
 * The long-prompt cards a price record lists, and what kept any other out, in words. models.dev
 * lists one per `cost.tiers[]` entry whose `tier` is `{ type: "context", size: N }` (priced above
 * N prompt tokens); older entries name it `context_over_<N>k` (above N thousand). A tier of another
 * type is no long-prompt card and is not guessed at; it is only noted. A context tier that cannot
 * be read (no usable size, a price missing or out of bounds) is `unreadable`: the record has a
 * card the prefill cannot give.
 */
function longPromptCards(
  c: Obj,
  per: 'token' | 'million',
  names: readonly string[],
): { cards: LongPrompt[]; unreadable: boolean; notes: string[] } {
  const cards = new Map<string, LongPrompt>();
  const notes: string[] = [];
  let unreadable = false;
  const take = (where: string, size: number | null, from: Obj) => {
    if (size === null) {
      notes.push(`${where} is a context tier with no usable size`);
      unreadable = true;
      return;
    }
    const second = wholeCard(from, per, names);
    if (typeof second === 'string') {
      notes.push(`${where} (above ${size} prompt tokens) has ${second}`);
      unreadable = true;
      return;
    }
    const found = { aboveInputTokens: size, card: second };
    const key = cardKey(found);
    if (!cards.has(key)) cards.set(key, found);
  };
  for (const k of Object.keys(c)) {
    const m = /^context_over_([0-9]{1,6})k$/.exec(k);
    if (m !== null) take(k, count(Number(m[1]) * 1000), obj(c[k]));
  }
  const tiers = c.tiers;
  if (tiers !== undefined && !Array.isArray(tiers)) {
    notes.push('tiers is not a list');
    unreadable = true;
  }
  if (Array.isArray(tiers)) {
    for (const [i, t] of tiers.entries()) {
      const tier = obj(obj(t).tier);
      if (tier.type !== 'context') {
        const type = typeof tier.type === 'string' ? `"${tier.type.slice(0, 40)}"` : 'missing';
        notes.push(`tiers[${i}] is not a long-prompt card (type ${type}), so it was not read`);
        continue;
      }
      take(`tiers[${i}]`, count(tier.size), obj(t));
    }
  }
  return { cards: [...cards.values()], unreadable, notes };
}

/**
 * Prices in the ledger's form (USD), and a note in words when the record lists a price the result
 * does not hold. A second card stands only whole, beside a whole first one (S§4.4), and only when
 * the record lists exactly one that can be read: the price record holds one second card, so with
 * two, or one unreadable, `longPrompt` is null and the note says why. The first card is kept.
 */
function pricesOf(
  c: Obj,
  per: 'token' | 'million',
  names: readonly string[],
): { prices: EndpointPrices | null; note: string | null } {
  const read = card(c, per, names);
  const notes: string[] = [];
  // Every price, the first card's included, is bounded: above it, unknown and noted.
  const fields = Object.keys(read) as (keyof EndpointPriceCard)[];
  const over = fields.filter((f) => (read[f] ?? 0) > MAX_PRICE_NANOS);
  const standard: EndpointPriceCard = { ...read };
  for (const f of over) {
    standard[f] = null;
    const name = names[fields.indexOf(f)] ?? f;
    notes.push(`the ${name} price is above USD 10,000 per million tokens and is taken as unknown`);
  }
  // OpenRouter's per-request fee (USD per request): the price record has no place for it.
  if (per === 'token') {
    const fee = c.request;
    const text = typeof fee === 'string' ? fee.trim() : null;
    const nanos = text === null ? 0 : nanosFromDecimal(text);
    if (text !== null && nanos !== 0) {
      notes.push(
        `a per-request fee of ${text.slice(0, 40)} USD is listed, which the price record cannot hold`,
      );
    }
  }
  if (Object.values(standard).every((p) => p === null)) {
    return { prices: null, note: notes.length === 0 ? null : notes.join('; ') };
  }
  const long = longPromptCards(c, per, names);
  const { cards, unreadable } = long;
  for (const note of long.notes) notes.push(note);
  let longPrompt: EndpointPrices['longPrompt'] = null;
  if (cards.length > 1) {
    notes.push(`${cards.length} long-prompt cards listed and the price record holds one`);
  } else if (cards.length === 1 && !unreadable) {
    if (whole(standard)) longPrompt = cards[0] ?? null;
    else notes.push('a second card stands only beside a whole first card');
  }
  const missed = longPrompt === null && (cards.length > 0 || unreadable);
  const note =
    notes.length === 0
      ? null
      : `${missed ? 'no long-prompt card taken: prices above its threshold are not known; ' : ''}${notes.join('; ')}`;
  return { prices: { currency: 'USD', standard, longPrompt }, note };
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
  readPerTokenPrices(pricing).prices;

/**
 * Prices from a per-token `pricing` record, and a note in words of what the record lists that the
 * prices do not hold (a price past the bound, a second card not taken, a per-request fee).
 */
export const readPerTokenPrices = (
  pricing: unknown,
): { readonly prices: EndpointPrices | null; readonly note: string | null } => {
  const read = pricesOf(obj(pricing), 'token', PER_TOKEN_PRICE_NAMES);
  return { prices: read.prices, note: read.note === null ? null : capped(read.note) };
};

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
  if (wire === 'anthropic_messages') {
    return host === 'api.anthropic.com'
      ? { base: 'https://models.dev', path: '/api.json', provider: 'anthropic' }
      : null;
  }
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
    seen: {
      found: prefill !== null,
      ...(prefill?.priceNote === undefined ? {} : { priceNote: prefill.priceNote }),
    },
    message: result.ok
      ? null
      : result.failure.message === null
        ? null
        : capped(result.failure.message),
  };
  return { prefill, exchanges: [exchange], requests };
}

function find(provider: string | null, model: string, parsed: unknown): Prefill | null {
  const withNote = (
    found: Omit<Prefill, 'prices' | 'priceNote'>,
    priced: { prices: EndpointPrices | null; note: string | null },
  ): Prefill => ({
    ...found,
    prices: priced.prices,
    ...(priced.note === null ? {} : { priceNote: capped(priced.note) }),
  });
  if (provider === null) {
    const list = obj(parsed).data;
    const item = Array.isArray(list) ? list.map(obj).find((m) => m.id === model) : undefined;
    if (item === undefined) return null;
    return withNote(
      {
        source: 'openrouter',
        contextLength: count(item.context_length),
        maxOutputTokens: count(obj(item.top_provider).max_completion_tokens),
      },
      pricesOf(obj(item.pricing), 'token', PER_TOKEN_PRICE_NAMES),
    );
  }
  const item = obj(obj(obj(obj(parsed)[provider]).models)[model]);
  if (Object.keys(item).length === 0) return null;
  const limit = obj(item.limit);
  return withNote(
    {
      source: 'models.dev',
      contextLength: count(limit.context),
      maxOutputTokens: count(limit.output),
    },
    pricesOf(obj(item.cost), 'million', MODELS_DEV),
  );
}
