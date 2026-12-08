// Cost from an endpoint's prices (S§4.4, S§5.7). Every expected figure below is worked by hand
// in the comment beside it: tokens times nano-units per million tokens, summed, divided by one
// million, rounded up once.
import type { EndpointPrices } from '@agentic-dasher/shared';
import { describe, expect, it } from 'vitest';
import {
  callCost,
  costFromPrices,
  failedCallCost,
  nanosFromDecimal,
  type Usage,
  worstCaseCost,
} from '../src/index.ts';

function usage(
  input: number | null,
  cacheRead: number | null,
  cacheWrite: number | null,
  output: number | null,
  reasoning: number | null = null,
): Usage {
  return {
    'gen_ai.usage.input_tokens': input,
    'gen_ai.usage.cache_read.input_tokens': cacheRead,
    'gen_ai.usage.cache_write.input_tokens': cacheWrite,
    'gen_ai.usage.output_tokens': output,
    'gen_ai.usage.reasoning.output_tokens': reasoning,
  };
}

// Claude Haiku 5.5 list prices (evals/wire/README.md) in USD nano-units per million tokens, with
// an illustrative second card above 100K prompt tokens.
const haiku: EndpointPrices = {
  currency: 'USD',
  standard: {
    inputNanosPerMTok: 100_000_000, // $0.10
    outputNanosPerMTok: 500_000_000, // $0.50
    cacheReadNanosPerMTok: 10_000_000, // $0.01
    cacheWriteNanosPerMTok: 125_000_000, // $0.125
  },
  longPrompt: {
    aboveInputTokens: 100_000,
    card: {
      inputNanosPerMTok: 200_000_000,
      outputNanosPerMTok: 750_000_000,
      cacheReadNanosPerMTok: 20_000_000,
      cacheWriteNanosPerMTok: 250_000_000,
    },
  },
};

const settings = (amountNanos: number) => ({ source: 'settings', amountNanos, currency: 'USD' });
const NONE = { source: 'none' };

describe('costFromPrices: the standard card', () => {
  it('prices uncached input, cache reads, cache writes and output apart', () => {
    // messages-cache-first: 17 uncached + 3,628 written, 3 out.
    // 17×100,000,000 + 3,628×125,000,000 + 3×500,000,000 = 456,700,000,000 → 456,700
    expect(costFromPrices(usage(3645, 0, 3628, 3), haiku)).toEqual(settings(456_700));
    // messages-cache-second: 16 uncached + 3,628 read, 3 out.
    // 16×100,000,000 + 3,628×10,000,000 + 3×500,000,000 = 39,380,000,000 → 39,380
    expect(costFromPrices(usage(3644, 3628, 0, 3), haiku)).toEqual(settings(39_380));
  });

  it('charges reasoning as the output it is part of, not again', () => {
    // messages-thinking-summarized: 52 in, 38 out of which 35 thinking.
    // 52×100,000,000 + 38×500,000,000 = 24,200,000,000 → 24,200
    expect(costFromPrices(usage(52, 0, 0, 38, 35), haiku)).toEqual(settings(24_200));
  });

  it('charges unreported cache counts as input where the card prices no cache', () => {
    const card = { ...haiku.standard, cacheReadNanosPerMTok: null, cacheWriteNanosPerMTok: null };
    const flat: EndpointPrices = { ...haiku, standard: card, longPrompt: null };
    // 1,000×100,000,000 + 10×500,000,000 = 105,000,000,000 → 105,000
    expect(costFromPrices(usage(1000, null, null, 10), flat)).toEqual(settings(105_000));
  });

  it('a price is needed only for a count that is not zero', () => {
    const card = { ...haiku.standard, outputNanosPerMTok: null, cacheWriteNanosPerMTok: null };
    const noOutput: EndpointPrices = { ...haiku, standard: card, longPrompt: null };
    // 200 uncached + 800 read: 200×100,000,000 + 800×10,000,000 = 28,000,000,000 → 28,000
    expect(costFromPrices(usage(1000, 800, 0, 0), noOutput)).toEqual(settings(28_000));
  });
});

describe('costFromPrices: the second rate card', () => {
  it('selects the card by the normalised input, strictly above the threshold', () => {
    // 100,000 is not above 100,000: standard. 100,000×100,000,000 = 10^13 → 10,000,000
    expect(costFromPrices(usage(100_000, 0, 0, 0), haiku)).toEqual(settings(10_000_000));
    // 100,001 is: long card. 100,001×200,000,000 = 20,000,200,000,000 → 20,000,200
    expect(costFromPrices(usage(100_001, 0, 0, 0), haiku)).toEqual(settings(20_000_200));
  });

  it('counts cached tokens towards the threshold', () => {
    // 100,001 in, of which 100,000 read: 1 uncached. Long card:
    // 1×200,000,000 + 100,000×20,000,000 = 2,000,200,000,000 → 2,000,200
    expect(costFromPrices(usage(100_001, 100_000, 0, 0), haiku)).toEqual(settings(2_000_200));
  });

  it('prices every part of a long prompt on the long card', () => {
    // 150,000 uncached, 1,000 out: 150,000×200,000,000 + 1,000×750,000,000
    // = 30,000,000,000,000 + 750,000,000,000 = 30,750,000,000,000 → 30,750,000
    expect(costFromPrices(usage(150_000, 0, 0, 1000), haiku)).toEqual(settings(30_750_000));
  });
});

describe('costFromPrices: unknown is never zero and never a partial sum', () => {
  it('is unknown when a count the price needs was not reported', () => {
    expect(costFromPrices(usage(null, 0, 0, 10), haiku)).toEqual(NONE);
    expect(costFromPrices(usage(1000, 0, 0, null), haiku)).toEqual(NONE);
    // The card prices cache writes above the input price: an unreported write count could hide
    // tokens billed dearer than input, so it is needed.
    expect(costFromPrices(usage(1000, 0, null, 10), haiku)).toEqual(NONE);
  });

  it('charges an unreported cache-read count as uncached input where reads cost no more', () => {
    // Read price 10,000,000 ≤ input price 100,000,000: all 1,000 as uncached input, a safe
    // over-count. 1,000×100,000,000 + 10×500,000,000 = 105,000,000,000 → 105,000
    expect(costFromPrices(usage(1000, null, 0, 10), haiku)).toEqual(settings(105_000));
    // A read price above the input price would under-count: unknown.
    const dearRead = { ...haiku.standard, cacheReadNanosPerMTok: 100_000_001 };
    const prices: EndpointPrices = { ...haiku, standard: dearRead };
    expect(costFromPrices(usage(1000, null, 0, 10), prices)).toEqual(NONE);
    // A read price beside no input price cannot be compared: unknown.
    const noInput = { ...haiku.standard, inputNanosPerMTok: null };
    expect(costFromPrices(usage(1000, null, 0, 10), { ...haiku, standard: noInput })).toEqual(NONE);
  });

  it('is unknown when the reasoning count is not a count or exceeds output', () => {
    expect(costFromPrices(usage(52, 0, 0, 38, 39), haiku)).toEqual(NONE);
    expect(costFromPrices(usage(52, 0, 0, 38, -1), haiku)).toEqual(NONE);
    expect(costFromPrices(usage(52, 0, 0, 38, Number.NaN), haiku)).toEqual(NONE);
    expect(costFromPrices(usage(52, 0, 0, 38, 1.5), haiku)).toEqual(NONE);
    // Equal to output, or unreported, is fine: 24,200 as above.
    expect(costFromPrices(usage(52, 0, 0, 38, 38), haiku)).toEqual(settings(24_200));
    expect(costFromPrices(usage(52, 0, 0, 38, null), haiku)).toEqual(settings(24_200));
  });

  it('is unknown when a needed price is missing', () => {
    const noOutput = { ...haiku.standard, outputNanosPerMTok: null };
    expect(costFromPrices(usage(1000, 0, 0, 10), { ...haiku, standard: noOutput })).toEqual(NONE);
    const noRead = { ...haiku.standard, cacheReadNanosPerMTok: null };
    expect(costFromPrices(usage(1000, 500, 0, 10), { ...haiku, standard: noRead })).toEqual(NONE);
    const noInput = { ...haiku.standard, inputNanosPerMTok: null };
    expect(costFromPrices(usage(1000, 0, 0, 10), { ...haiku, standard: noInput })).toEqual(NONE);
  });

  it('is unknown for a long prompt whose cache-write count the long card needs', () => {
    expect(costFromPrices(usage(100_001, 0, null, 0), haiku)).toEqual(NONE);
  });

  it('is unknown with no price at all, even for zero tokens', () => {
    const empty = {
      inputNanosPerMTok: null,
      outputNanosPerMTok: null,
      cacheReadNanosPerMTok: null,
      cacheWriteNanosPerMTok: null,
    };
    expect(costFromPrices(usage(0, 0, 0, 0), { ...haiku, standard: empty })).toEqual(NONE);
  });

  it('is unknown when cached tokens exceed the input that includes them', () => {
    expect(costFromPrices(usage(100, 80, 30, 1), haiku)).toEqual(NONE);
  });
});

describe('costFromPrices: exact integer arithmetic, rounded up once', () => {
  const card = (input: number, output: number): EndpointPrices => ({
    currency: 'USD',
    standard: {
      inputNanosPerMTok: input,
      outputNanosPerMTok: output,
      cacheReadNanosPerMTok: null,
      cacheWriteNanosPerMTok: null,
    },
    longPrompt: null,
  });

  it('rounds a fraction of the last nano up', () => {
    // 1×1 = 1 → 0.000001 → 1
    expect(costFromPrices(usage(1, null, null, 0), card(1, 1))).toEqual(settings(1));
    // 1,000,000×1 = 1,000,000 → exactly 1
    expect(costFromPrices(usage(1_000_000, null, null, 0), card(1, 1))).toEqual(settings(1));
    // 1,000,001×1 → 1.000001 → 2
    expect(costFromPrices(usage(1_000_001, null, null, 0), card(1, 1))).toEqual(settings(2));
    // 7×100,000,001 = 700,000,007 → 700.000007 → 701
    expect(costFromPrices(usage(7, null, null, 0), card(100_000_001, 1))).toEqual(settings(701));
  });

  it('sums the parts before rounding, so the result is the exact cost rounded up', () => {
    // 1×400,000 + 1×600,000 = 1,000,000 → exactly 1 (rounding each part would give 2)
    expect(costFromPrices(usage(1, null, null, 1), card(400_000, 600_000))).toEqual(settings(1));
  });

  it('does not under-count where floating point would', () => {
    // 1,952,102 × 33,772,502,902 = 65,927,370,460,000,004 (exact) → 65,927,370,461. As a float
    // the product loses its last 4, so the float path lands on a whole 65,927,370,460.
    const tokens = 1_952_102;
    const price = 33_772_502_902;
    expect(Math.ceil((tokens * price) / 1e6)).toBe(65_927_370_460); // the float path under-counts
    expect(costFromPrices(usage(0, null, null, tokens), card(1, price))).toEqual(
      settings(65_927_370_461),
    );
  });

  it('is exact at 2^53 scale', () => {
    const max = Number.MAX_SAFE_INTEGER; // 9,007,199,254,740,991
    // 9,007,199,254,740,991 × 1 → 9,007,199,254.740991 → 9,007,199,255
    expect(costFromPrices(usage(max, null, null, 0), card(1, 1))).toEqual(settings(9_007_199_255));
    // 1 × 9,007,199,254,740,991 → the same
    expect(costFromPrices(usage(0, null, null, 1), card(1, max))).toEqual(settings(9_007_199_255));
    // 9,007,199,254,740,991 × 999,999 = 9,007,190,247,541,736,259,009 → 9,007,190,247,541,737
    expect(Math.ceil((max * 999_999) / 1e6)).toBe(9_007_190_247_541_736);
    expect(costFromPrices(usage(max, null, null, 0), card(999_999, 1))).toEqual(
      settings(9_007_190_247_541_737),
    );
  });

  it('is unknown, not wrapped or clamped, when the cost passes the safe integer range', () => {
    expect(
      costFromPrices(usage(Number.MAX_SAFE_INTEGER, null, null, 0), card(1_000_001, 1)),
    ).toEqual(NONE);
  });
});

describe('nanosFromDecimal: a provider-reported cost read from its decimal text', () => {
  it('reads exact decimals', () => {
    expect(nanosFromDecimal('0')).toBe(0);
    expect(nanosFromDecimal('1')).toBe(1_000_000_000);
    expect(nanosFromDecimal('0.000412350')).toBe(412_350);
    expect(nanosFromDecimal('0.03')).toBe(30_000_000);
    expect(nanosFromDecimal('1.5e-5')).toBe(15_000);
    expect(nanosFromDecimal('2E+1')).toBe(20_000_000_000);
  });

  it('rounds any digit past the ninth decimal up', () => {
    // 0.0000123456789 = 12,345.6789 nano → 12,346
    expect(nanosFromDecimal('0.0000123456789')).toBe(12_346);
    // 1.000000000001 nano → 2
    expect(nanosFromDecimal('0.000000001000000000001')).toBe(2);
    // 10^-12 → 0.001 nano → 1
    expect(nanosFromDecimal('1e-12')).toBe(1);
    // trailing zeros past the ninth decimal are not a fraction
    expect(nanosFromDecimal('0.0000000010000')).toBe(1);
  });

  it('refuses what is not a non-negative decimal', () => {
    for (const text of ['', ' ', '-0.1', 'abc', '0x10', '1,5', 'NaN', 'Infinity', '.5', '1.']) {
      expect(nanosFromDecimal(text), text).toBeNull();
    }
  });

  it('refuses an amount past the safe integer range', () => {
    expect(nanosFromDecimal('1e10')).toBeNull();
  });
});

describe('callCost: the provider figure first (S§5.7)', () => {
  const u = usage(52, 0, 0, 38);

  it('takes the provider cost over the settings prices', () => {
    expect(callCost(u, '0.0000123456789', haiku)).toEqual({
      source: 'provider',
      amountNanos: 12_346,
      currency: 'USD',
    });
  });

  it('reads a cost sent as a JSON number through its shortest round-trip text', () => {
    // String(0.00000015) is "1.5e-7": 150 nano exactly.
    expect(callCost(u, String(0.00000015), haiku)).toMatchObject({ amountNanos: 150 });
    // String(0.0004123) is "0.0004123": 412,300 nano.
    expect(callCost(u, String(0.0004123), haiku)).toMatchObject({ amountNanos: 412_300 });
  });

  it('falls back to the settings prices without a readable provider cost', () => {
    expect(callCost(u, null, haiku)).toEqual(settings(24_200));
    expect(callCost(u, 'not a number', haiku)).toEqual(settings(24_200));
  });

  it('is unknown when neither gives a cost', () => {
    expect(callCost(usage(52, 0, 0, null), null, haiku)).toEqual(NONE);
  });
});

describe('worstCaseCost: the reservation before a call', () => {
  it('charges all input at the dearest input-side price and all output at the output price', () => {
    // max(100,000,000, 10,000,000, 125,000,000) = 125,000,000.
    // 10,000×125,000,000 + 1,000×500,000,000 = 1,750,000,000,000 → 1,750,000
    expect(worstCaseCost(haiku, 10_000, 1000)).toEqual(settings(1_750_000));
  });

  it('takes the dearer card when the prompt may cross the threshold', () => {
    // standard: 200,000×125,000,000 + 1,000×500,000,000 → 25,500,000
    // long: 200,000×250,000,000 + 1,000×750,000,000 → 50,750,000
    expect(worstCaseCost(haiku, 200_000, 1000)).toEqual(settings(50_750_000));
    const cheapLong: EndpointPrices = {
      ...haiku,
      longPrompt: {
        aboveInputTokens: 100_000,
        card: {
          inputNanosPerMTok: 1,
          outputNanosPerMTok: 500_000_000,
          cacheReadNanosPerMTok: 10_000_000,
          cacheWriteNanosPerMTok: 125_000_000,
        },
      },
    };
    expect(worstCaseCost(cheapLong, 200_000, 1000)).toEqual(settings(25_500_000));
  });

  it('switches to the long card at one token above the threshold, not at it', () => {
    // At 100,000: standard only. 100,000×125,000,000 = 12,500,000,000,000 → 12,500,000
    expect(worstCaseCost(haiku, 100_000, 0)).toEqual(settings(12_500_000));
    // At 100,001: the long card may apply. 100,001×250,000,000 = 25,000,250,000,000 → 25,000,250
    expect(worstCaseCost(haiku, 100_001, 0)).toEqual(settings(25_000_250));
  });

  it('is unknown without an input or output price', () => {
    const noOutput = { ...haiku.standard, outputNanosPerMTok: null };
    expect(worstCaseCost({ ...haiku, standard: noOutput }, 1000, 100)).toEqual(NONE);
  });

  it('is never below the cost of a call within the limits', () => {
    const maxIn = 120_000;
    const maxOut = 2000;
    const reserve = worstCaseCost(haiku, maxIn, maxOut);
    if (reserve.source === 'none') throw new Error('expected a reservation');
    for (const input of [0, 1, 99_999, 100_000, 100_001, maxIn]) {
      for (const share of [0, 0.5, 1]) {
        const cached = Math.floor(input * share);
        for (const [read, write] of [
          [cached, 0],
          [0, cached],
          [cached - Math.floor(cached / 2), Math.floor(cached / 2)],
        ] as const) {
          for (const output of [0, 1, maxOut]) {
            const cost = costFromPrices(usage(input, read, write, output), haiku);
            if (cost.source === 'none') throw new Error('expected a cost');
            expect(cost.amountNanos).toBeLessThanOrEqual(reserve.amountNanos);
          }
        }
      }
    }
  });
});

describe('failedCallCost: settling a call that failed part way', () => {
  // Reserved for at most 4,000 input and 512 output tokens:
  // 4,000×125,000,000 + 512×500,000,000 = 756,000,000,000 → 756,000
  const reservation = worstCaseCost(haiku, 4000, 512);

  it('raises the output to the maximum: the tokens generated before the cut were billed', () => {
    expect(reservation).toEqual(settings(756_000));
    // A stream cut after message_start: 1,000 in, 1 out seen. Settled as 1,000 in, 512 out:
    // 1,000×100,000,000 + 512×500,000,000 = 356,000,000,000 → 356,000
    expect(failedCallCost(usage(1000, 0, 0, 1), haiku, 512, reservation)).toEqual(
      settings(356_000),
    );
    // An unreported output count is raised the same way.
    expect(failedCallCost(usage(1000, 0, 0, null), haiku, 512, reservation)).toEqual(
      settings(356_000),
    );
  });

  it('keeps an output count already above the maximum', () => {
    // 1,000×100,000,000 + 600×500,000,000 = 400,000,000,000 → 400,000
    expect(failedCallCost(usage(1000, 0, 0, 600), haiku, 512, reservation)).toEqual(
      settings(400_000),
    );
  });

  it('ignores a reasoning count, which the raised output includes', () => {
    expect(failedCallCost(usage(1000, 0, 0, 1, 900), haiku, 512, reservation)).toEqual(
      settings(356_000),
    );
  });

  it('settles at the reservation with no usage', () => {
    expect(failedCallCost(null, haiku, 512, reservation)).toEqual(reservation);
  });

  it('settles at the reservation when the usage leaves the cost unknown', () => {
    expect(failedCallCost(usage(null, 0, 0, 1), haiku, 512, reservation)).toEqual(reservation);
    expect(failedCallCost(usage(1000, 0, null, 1), haiku, 512, reservation)).toEqual(reservation);
  });
});
