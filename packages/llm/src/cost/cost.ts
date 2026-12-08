// Cost of a call (S§4.4, S§5.7): the provider's figure when it reports one, else the endpoint's
// settings prices, else unknown, which has no amount and is never zero. Pure functions over exact
// integers (BigInt): prices are nano-units per million tokens, so a cost is the sum of tokens ×
// price over its parts, divided by one million and rounded up once. A spend cap is never
// under-counted, and a cost is never a partial sum.
import type { EndpointPriceCard, EndpointPrices, RunCost } from '@agentic-dasher/shared';
import type { Usage } from '../seam/seam.ts';

const PER_MILLION = 1_000_000n;
const MAX_SAFE = BigInt(Number.MAX_SAFE_INTEGER);
const UNKNOWN: RunCost = { source: 'none' };

const isCount = (n: number) => Number.isSafeInteger(n) && n >= 0;

/** Whole nano-units of a total in nano-units × tokens per million, rounded up; null past 2^53. */
function ceilNanos(total: bigint): number | null {
  const nanos = total / PER_MILLION + (total % PER_MILLION > 0n ? 1n : 0n);
  return nanos <= MAX_SAFE ? Number(nanos) : null;
}

/** The card a prompt of `inputTokens` (normalised, cached included) is priced by. */
function cardFor(prices: EndpointPrices, inputTokens: number): EndpointPriceCard {
  const long = prices.longPrompt;
  return long !== null && inputTokens > long.aboveInputTokens ? long.card : prices.standard;
}

/**
 * A cache count as the card needs it; undefined makes the cost unknown. An unreported count is 0,
 * so any such tokens stay in the uncached input and are charged at the input price, where that
 * cannot under-count: the card does not price the count, or (`cheaperThanInput`, cache reads)
 * prices it at most at the input price. An unreported cache-write count beside a cache-write price
 * is unknown: a card prices cache writes wherever the provider bills them, dearer than input.
 */
function cacheCount(
  count: number | null,
  price: number | null,
  inputPrice: number | null,
  cheaperThanInput: boolean,
): number | undefined {
  if (count !== null) return count;
  if (price === null) return 0;
  return cheaperThanInput && inputPrice !== null && price <= inputPrice ? 0 : undefined;
}

/**
 * The cost of a call's usage at the endpoint's settings prices. Uncached input is input minus
 * cache reads minus cache writes; reasoning is part of output and not charged again. Unknown when
 * input or output was not reported, when a cache count the card needs was not (`cacheCount`), when
 * a price is missing for a count above zero, when the card has no price at all, or when the counts
 * contradict each other (cached above input, reasoning above output or not a count).
 */
export function costFromPrices(usage: Usage, prices: EndpointPrices): RunCost {
  const input = usage['gen_ai.usage.input_tokens'];
  const output = usage['gen_ai.usage.output_tokens'];
  if (input === null || output === null) return UNKNOWN;
  const reasoning = usage['gen_ai.usage.reasoning.output_tokens'];
  if (reasoning !== null && (!isCount(reasoning) || reasoning > output)) return UNKNOWN;
  const card = cardFor(prices, input);
  const priced = [
    card.inputNanosPerMTok,
    card.outputNanosPerMTok,
    card.cacheReadNanosPerMTok,
    card.cacheWriteNanosPerMTok,
  ];
  if (priced.every((p) => p === null)) return UNKNOWN;
  const read = cacheCount(
    usage['gen_ai.usage.cache_read.input_tokens'],
    card.cacheReadNanosPerMTok,
    card.inputNanosPerMTok,
    true,
  );
  const write = cacheCount(
    usage['gen_ai.usage.cache_write.input_tokens'],
    card.cacheWriteNanosPerMTok,
    card.inputNanosPerMTok,
    false,
  );
  if (read === undefined || write === undefined) return UNKNOWN;
  const parts: readonly [number, number | null][] = [
    [input - read - write, card.inputNanosPerMTok],
    [read, card.cacheReadNanosPerMTok],
    [write, card.cacheWriteNanosPerMTok],
    [output, card.outputNanosPerMTok],
  ];
  let total = 0n;
  for (const [count, price] of parts) {
    if (!isCount(count)) return UNKNOWN;
    if (count === 0) continue;
    if (price === null || !isCount(price)) return UNKNOWN;
    total += BigInt(count) * BigInt(price);
  }
  const amountNanos = ceilNanos(total);
  if (amountNanos === null) return UNKNOWN;
  return { source: 'settings', amountNanos, currency: prices.currency };
}

/**
 * A provider-reported cost from its decimal text, in nano-units: read exactly, never through a
 * float, and rounded up past the ninth decimal. Accepts digits with an optional fraction and
 * exponent (`0.000412`, `1.5e-5`); null for anything else, a negative, or past 2^53 nano-units.
 */
export function nanosFromDecimal(text: string): number | null {
  const m = /^([0-9]+)(?:\.([0-9]+))?(?:[eE]([+-]?[0-9]{1,3}))?$/.exec(text);
  if (m === null) return null;
  const fraction = m[2] ?? '';
  const digits = BigInt(`${m[1]}${fraction}`);
  const shift = Number(m[3] ?? '0') - fraction.length + 9;
  if (shift >= 0) {
    const nanos = digits * 10n ** BigInt(shift);
    return nanos <= MAX_SAFE ? Number(nanos) : null;
  }
  const divisor = 10n ** BigInt(-shift);
  const nanos = digits / divisor + (digits % divisor > 0n ? 1n : 0n);
  return nanos <= MAX_SAFE ? Number(nanos) : null;
}

/**
 * A call's cost and its source (S§5.7): the provider's figure when it reports a readable one
 * (taken to be in the prices' currency, the endpoint's billing currency), else the settings
 * prices, else unknown.
 */
export function callCost(
  usage: Usage,
  providerCost: string | null,
  prices: EndpointPrices,
): RunCost {
  const nanos = providerCost === null ? null : nanosFromDecimal(providerCost);
  if (nanos !== null) return { source: 'provider', amountNanos: nanos, currency: prices.currency };
  return costFromPrices(usage, prices);
}

/**
 * The most a call can cost at the settings prices, to reserve against the spend cap before it is
 * sent: every input token at the dearest input-side price (input, cache read, cache write) and
 * every output token at the output price, on whichever card the prompt could be priced by. Unknown
 * without an input or output price on such a card.
 *
 * Settling: a call that ends with a known cost settles at it; a failed call settles at
 * `failedCallCost`, which falls back to this reservation, never to zero.
 */
export function worstCaseCost(
  prices: EndpointPrices,
  maxInputTokens: number,
  maxOutputTokens: number,
): RunCost {
  if (!isCount(maxInputTokens) || !isCount(maxOutputTokens)) return UNKNOWN;
  const cards = [prices.standard];
  if (prices.longPrompt !== null && maxInputTokens > prices.longPrompt.aboveInputTokens) {
    cards.push(prices.longPrompt.card);
  }
  let worst = 0n;
  for (const card of cards) {
    const output = card.outputNanosPerMTok;
    if (card.inputNanosPerMTok === null || output === null) return UNKNOWN;
    const input = Math.max(
      card.inputNanosPerMTok,
      card.cacheReadNanosPerMTok ?? 0,
      card.cacheWriteNanosPerMTok ?? 0,
    );
    if (!isCount(input) || !isCount(output)) return UNKNOWN;
    const total = BigInt(maxInputTokens) * BigInt(input) + BigInt(maxOutputTokens) * BigInt(output);
    if (total > worst) worst = total;
  }
  const amountNanos = ceilNanos(worst);
  if (amountNanos === null) return UNKNOWN;
  return { source: 'settings', amountNanos, currency: prices.currency };
}

/**
 * What a failed call settles at against the spend cap: tokens may have been billed before it
 * failed, and output generated before a cut is billed but never seen. With no usage
 * (`WireFailure.usage` null), the reservation. Otherwise the cost of that usage with the output
 * raised to the request's `maxOutputTokens` (an output count already above it is kept; reasoning
 * is dropped, since the raised output includes it); where that cost is unknown, the reservation.
 */
export function failedCallCost(
  usage: Usage | null,
  prices: EndpointPrices,
  maxOutputTokens: number,
  reservation: RunCost,
): RunCost {
  if (usage === null) return reservation;
  const output = usage['gen_ai.usage.output_tokens'];
  const raised: Usage = {
    ...usage,
    'gen_ai.usage.output_tokens':
      output === null ? maxOutputTokens : Math.max(output, maxOutputTokens),
    'gen_ai.usage.reasoning.output_tokens': null,
  };
  const cost = costFromPrices(raised, prices);
  if (cost.source === 'none') return reservation;
  return cost;
}
