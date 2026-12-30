// The prefill's second rate card. models.dev lists a long-prompt card under `cost.tiers[]`: the
// fixture `fixtures/models-dev-claude-haiku-5-5.json` holds Claude Haiku 5.5's `cost` object as
// models.dev listed it on 2026-12-08 (USD per million tokens), inside api.json's provider and model
// keys. The older `context_over_<N>k` form is read too (prefill.test.ts). A tier the prefill cannot
// read as exactly one long-prompt card leaves `longPrompt` null, keeps the first card, and says why
// in the prefill exchange's `priceNote`, so the record never claims a second card it lacks.
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  EndpointKey,
  nanosPerMillionTokens,
  type ProbeResult,
  prefillFromCatalogues,
  probeEndpoint,
} from '../../src/index.ts';
import { cpuClock } from '../thread-cpu.ts';
import { MODEL, messagesRoute, routed } from './helpers.ts';

const REAL = readFileSync(
  new URL('./fixtures/models-dev-claude-haiku-5-5.json', import.meta.url),
  'utf8',
);

/** Haiku 5.5's first card as models.dev listed it, in nano-units per million tokens. */
const BASE = {
  inputNanosPerMTok: 100_000_000,
  outputNanosPerMTok: 500_000_000,
  cacheReadNanosPerMTok: 10_000_000,
  cacheWriteNanosPerMTok: 125_000_000,
};

/** The fixture's catalogue with its `cost` object changed by `edit`. */
function catalogueWith(edit: (cost: Record<string, unknown>) => void): string {
  const doc = JSON.parse(REAL);
  edit(doc.anthropic.models[MODEL].cost);
  return JSON.stringify(doc);
}

/** The real tier, with `over` laid on top of it. */
const tier = (over: Record<string, unknown> = {}) => ({
  input: 0.5,
  output: 2.5,
  cache_read: 0.05,
  cache_write: 0.625,
  tier: { type: 'context', size: 100000 },
  ...over,
});

async function prefillOf(body: string) {
  const fetch = routed(() => ({ headers: { 'content-type': 'application/json' }, chunks: [body] }));
  const r = await prefillFromCatalogues(
    { wire: 'anthropic_messages', baseUrl: 'https://api.anthropic.com/v1', model: MODEL },
    { fetch, signal: new AbortController().signal },
  );
  return { prefill: r.prefill, note: r.exchanges[0]?.seen.priceNote ?? null };
}

/** The first card kept, no second card, and a note that says why. */
async function noSecondCard(body: string, why: RegExp) {
  const { prefill, note } = await prefillOf(body);
  expect(prefill?.prices).toEqual({ currency: 'USD', standard: BASE, longPrompt: null });
  expect(typeof note).toBe('string');
  expect(note).toMatch(why);
}

function ok(r: ProbeResult) {
  if (!r.ok) throw new Error(`the probe failed: ${r.reason} ${r.message}`);
  return r;
}

describe("the prefill's second rate card", () => {
  it("reads models.dev's cost.tiers[] as it listed Claude Haiku 5.5 on 2026-12-08", async () => {
    const { prefill, note } = await prefillOf(REAL);
    expect(prefill?.prices).toEqual({
      currency: 'USD',
      standard: BASE,
      longPrompt: {
        aboveInputTokens: 100_000,
        card: {
          inputNanosPerMTok: 500_000_000,
          outputNanosPerMTok: 2_500_000_000,
          cacheReadNanosPerMTok: 50_000_000,
          cacheWriteNanosPerMTok: 625_000_000,
        },
      },
    });
    expect(note).toBeNull();
  });

  it('gives the probe the second card, marked as prefilled', async () => {
    const prefill = routed(() => ({
      headers: { 'content-type': 'application/json' },
      chunks: [REAL],
    }));
    const r = ok(
      await probeEndpoint({
        wire: 'anthropic_messages',
        baseUrl: 'https://api.anthropic.com/v1',
        model: MODEL,
        key: new EndpointKey('sk-ant-test-0123456789abcdefghijklmnop'),
        fetch: routed(messagesRoute),
        prefillFetch: prefill,
      }),
    );
    expect(r.sources.prices).toBe('models.dev');
    expect(r.prices?.longPrompt?.aboveInputTokens).toBe(100_000);
    expect(r.prices?.longPrompt?.card.inputNanosPerMTok).toBe(500_000_000);
  });

  it('converts decimal prices exactly, with no binary floating-point drift', () => {
    const cases: [string, number][] = [
      ['0.1', 100_000_000],
      ['0.01', 10_000_000],
      ['0.125', 125_000_000],
      ['0.625', 625_000_000],
      ['2.5', 2_500_000_000],
      ['0.05', 50_000_000],
      ['0.5', 500_000_000],
    ];
    // The digits are read as text (prefill.test.ts shows 0.067, which a double would round up).
    for (const [text, nanos] of cases) {
      expect(nanosPerMillionTokens(text, 'million')).toBe(nanos);
      expect(Number.isSafeInteger(nanosPerMillionTokens(text, 'million'))).toBe(true);
    }
  });

  it('takes no tier whose type is not context, and says so', async () => {
    await noSecondCard(
      catalogueWith((c) => {
        c.tiers = [tier({ tier: { type: 'time', size: 100000 } })];
      }),
      /type "time"/,
    );
    await noSecondCard(
      catalogueWith((c) => {
        c.tiers = [tier({ tier: undefined })];
      }),
      /type/,
    );
  });

  it('takes no context tier without a usable size', async () => {
    for (const size of [undefined, 0, -100000, 100000.5, '1e5', 'big']) {
      await noSecondCard(
        catalogueWith((c) => {
          c.tiers = [tier({ tier: { type: 'context', size } })];
        }),
        /size/,
      );
    }
  });

  it('takes no second card when the catalogue lists more than one, and keeps the first', async () => {
    await noSecondCard(
      catalogueWith((c) => {
        c.tiers = [tier(), tier({ input: 1, tier: { type: 'context', size: 200000 } })];
      }),
      /2 long-prompt cards/,
    );
    // Two in the older form, or one in each form that disagree, are no better.
    await noSecondCard(
      catalogueWith((c) => {
        delete c.tiers;
        c.context_over_100k = { input: 0.5, output: 2.5, cache_read: 0.05, cache_write: 0.625 };
        c.context_over_200k = { input: 1, output: 5, cache_read: 0.1, cache_write: 1.25 };
      }),
      /2 long-prompt cards/,
    );
    await noSecondCard(
      catalogueWith((c) => {
        c.context_over_200k = { input: 1, output: 5, cache_read: 0.1, cache_write: 1.25 };
      }),
      /2 long-prompt cards/,
    );
  });

  it('reads the same card listed in both forms once', async () => {
    const { prefill, note } = await prefillOf(
      catalogueWith((c) => {
        c.context_over_100k = { input: 0.5, output: 2.5, cache_read: 0.05, cache_write: 0.625 };
      }),
    );
    expect(prefill?.prices?.longPrompt?.aboveInputTokens).toBe(100_000);
    expect(note).toBeNull();
  });

  it('takes no tier missing a price, or with a negative, non-finite or absurd one', async () => {
    const bad: [string, Record<string, unknown>][] = [
      ['missing', { cache_write: undefined }],
      ['null', { cache_read: null }],
      ['negative', { input: -0.5 }],
      // Written below as 1e400, which is Infinity once it passes through a double.
      ['non-finite', { output: Number.POSITIVE_INFINITY }],
      ['not a number', { output: 'free' }],
      // A million USD per million tokens: no model is priced near it.
      ['absurd', { output: 1_000_000 }],
    ];
    for (const [what, over] of bad) {
      let body = catalogueWith((c) => {
        c.tiers = [tier(over)];
      });
      // JSON.stringify writes Infinity as null; the catalogue's own text would be 1e400.
      if (what === 'non-finite') body = body.replace('"output":null', '"output":1e400');
      await noSecondCard(body, /price/);
    }
  });

  it('takes no card when another context tier cannot be read, though one can', async () => {
    await noSecondCard(
      catalogueWith((c) => {
        c.tiers = [
          tier(),
          tier({ cache_write: undefined, tier: { type: 'context', size: 200000 } }),
        ];
      }),
      /tiers\[1\] \(above 200000 prompt tokens\) has no usable cache_write price/,
    );
  });

  it('takes no second card beside an incomplete first card', async () => {
    const { prefill, note } = await prefillOf(
      catalogueWith((c) => {
        delete c.cache_write;
      }),
    );
    expect(prefill?.prices?.longPrompt).toBeNull();
    expect(prefill?.prices?.standard.cacheWriteNanosPerMTok).toBeNull();
    expect(note).toMatch(/first card/);
  });

  it('takes no second card from a tiers value that is not a list', async () => {
    await noSecondCard(
      catalogueWith((c) => {
        c.tiers = tier();
      }),
      /not a list/,
    );
  });
});

describe('a record that lists very many cards', () => {
  const many = (size: (i: number) => number) =>
    catalogueWith((cost) => {
      cost.tiers = Array.from({ length: 50_000 }, (_, i) =>
        tier({ tier: { type: 'context', size: size(i) } }),
      );
    });

  it('counts the different ones in time in proportion to their number', async () => {
    const spent = cpuClock();
    await noSecondCard(
      many((i) => i + 1),
      /50000 long-prompt cards listed/,
    );
    expect(spent()).toBeLessThan(1_500);
  });

  it('takes one card listed many times as one', async () => {
    expect((await prefillOf(many(() => 100_000))).prefill?.prices?.longPrompt).toMatchObject({
      aboveInputTokens: 100_000,
    });
  });
});
