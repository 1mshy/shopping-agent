// One batch through the server's judge step on the scripted adapter: no network.

import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EndpointKey, type WireRequest, wireFailure } from '@agentic-dasher/llm';
import { FakeAdapter, type FakeStep, fakeReply } from '@agentic-dasher/llm/testing';
import { UNKNOWN_CAPABILITIES } from '@agentic-dasher/shared';
import { afterEach, describe, expect, it } from 'vitest';
import { MESSAGES_BASE_URL } from '../../../apps/server/src/llm/store.ts';
import { createSqliteRunStore } from '../../../apps/server/src/runs/index.ts';
import {
  createSearchModels,
  type ModelEndpoint,
} from '../../../apps/server/src/search/model/index.ts';
import type { JudgeRequest } from '../../../apps/server/src/search/types.ts';
import { hits, SEC, World } from '../../../apps/server/test/search/harness.ts';
import { KeyLeak } from '../../search/lib/secret.ts';
import { appendLine } from '../lib/files.ts';
import type { Batch } from '../lib/plan.ts';
import { type Ask, decide, intentOf, type Listing } from '../lib/rows.ts';
import { baseUrlFrom, type Lab, openLab, WORST_BATCH_NANOS } from '../lib/step.ts';

const SECRET = 'sk-test-secret-key-0123456789';
const PRICES = {
  currency: 'USD',
  standard: {
    inputNanosPerMTok: 100_000_000,
    outputNanosPerMTok: 500_000_000,
    cacheReadNanosPerMTok: 10_000_000,
    cacheWriteNanosPerMTok: 125_000_000,
  },
  longPrompt: null,
} as const;

const endpoint = (fake: FakeAdapter, prices: ModelEndpoint['prices'] = PRICES): ModelEndpoint => ({
  adapter: fake,
  endpoint: {
    baseUrl: 'https://api.example.test/v1',
    model: 'fake-model',
    key: new EndpointKey(SECRET),
    capabilities: { ...UNKNOWN_CAPABILITIES, supportsJsonSchema: 'yes', supportsStrictMode: 'yes' },
  },
  role: 'judge',
  prices,
  pricesIncomplete: false,
  breaker: { isOpen: () => false, recordSuccess: () => {}, recordFailure: () => {} },
});

const ASK: Ask = {
  name: 'Acme ZX4400 Blender',
  brand: 'Acme',
  model: 'ZX4400',
  mustHave: [{ attribute: 'colour', value: 'black' }],
};
const row = (id: string, title: string, more: Partial<Listing> = {}) => ({
  id,
  listing: { title, brand: 'Acme', mpn: null, gtin: null, variant: {}, ...more },
});
const BATCH: Batch = {
  key: 'A/acme#1',
  part: 'A',
  trial: 1,
  ask: ASK,
  rows: [
    row('one', 'Acme ZX4400 Blender KJB220'),
    row('two', 'Blender 4.0 Acme ZX4400', { variant: { colour: 'black' }, mpn: 'KJB220' }),
  ],
};
const item = (id: string, relation = 'exact', reason = 'The title names it.') => ({
  id,
  relation,
  differingAttrs: relation === 'exact' ? [] : ['model'],
  reason,
});
const says = (...items: unknown[]): FakeStep => ({ reply: fakeReply(JSON.stringify({ items })) });

const labs: Lab[] = [];
afterEach(() => {
  for (const lab of labs.splice(0)) lab.close();
});
async function lab(steps: FakeStep[], prices?: ModelEndpoint['prices']) {
  const fake = new FakeAdapter(steps, 'anthropic_messages');
  const key = new EndpointKey(SECRET);
  const opened = await openLab({
    endpointFor: () => endpoint(fake, prices),
    model: 'fake-model',
    clean: (text) => key.scrub(text),
  });
  labs.push(opened);
  return { fake, judge: opened.judge };
}

describe('a batch through the judge step', () => {
  it('gives each row its verdict, the cost and the versions', async () => {
    const { judge } = await lab([says(item('L2', 'other_model'), item('L1'))]);
    const r = await judge(BATCH);
    expect(r).toMatchObject({
      key: BATCH.key,
      rows: ['one', 'two'],
      status: 'answered',
      verdicts: { one: 'exact', two: 'other_model' },
      differingAttrs: { one: [], two: ['model'] },
      // 100 input and 20 output tokens at the prices above.
      costNanos: 20_000,
      promptVersions: ['search-judge-1'],
    });
    expect(r.calls).toHaveLength(1);
  });

  it('asks the model again in a later trial: no verdict is read from a cache', async () => {
    const { fake, judge } = await lab([
      says(item('L1'), item('L2')),
      says(item('L1', 'unknown'), item('L2')),
    ]);
    expect((await judge(BATCH)).verdicts.one).toBe('exact');
    expect((await judge({ ...BATCH, key: 'A/acme#2', trial: 2 })).verdicts.one).toBe('unknown');
    expect(fake.calls).toHaveLength(2);
  });

  it('leaves a row the reply misses, twice, without a verdict', async () => {
    const { fake, judge } = await lab([says(item('L1')), says(item('L1'))]);
    const r = await judge(BATCH);
    expect(r).toMatchObject({ status: 'partial', verdicts: { one: 'exact' } });
    expect(r.verdicts).not.toHaveProperty('two');
    expect(fake.calls).toHaveLength(2);
    expect(r.costNanos).toBe(40_000);
  });

  it('has no verdict from an invalid reply and its invalid repair', async () => {
    const bad: FakeStep = { reply: fakeReply('I would rather not say.') };
    const { judge } = await lab([bad, bad]);
    expect(await judge(BATCH)).toMatchObject({ status: 'failed', verdicts: {} });
  });

  it('has none from a call that failed, whose worst case is booked', async () => {
    const { judge } = await lab([{ failure: wireFailure('aborted') }]);
    const r = await judge(BATCH);
    expect(r).toMatchObject({ status: 'failed', verdicts: {} });
    // The harness settles a failed call at what it held for it: 4,096 output tokens and the input's bound.
    expect(r.costNanos).toBeGreaterThan(4_096 * 500);
    expect(r.costNanos).toBeLessThan(WORST_BATCH_NANOS);
    expect(r.log).not.toEqual([]);
  });

  it('does not know the cost of an endpoint without prices', async () => {
    const { judge } = await lab([says(item('L1'), item('L2'))], null);
    expect((await judge(BATCH)).costNanos).toBeNull();
  });

  it('keeps no key, though a reply repeats it, and the file refuses one that is left', async () => {
    const { judge } = await lab([says(item('L1', 'exact', `It says ${SECRET}.`), item('L2'))]);
    const r = await judge(BATCH);
    const dir = mkdtempSync(join(tmpdir(), 'dasher-judge-test-'));
    try {
      appendLine(dir, r, SECRET);
      expect(readFileSync(join(dir, 'batches.jsonl'), 'utf8')).not.toContain(SECRET);
      expect(() => appendLine(dir, { ...r, log: [SECRET] }, SECRET)).toThrow(KeyLeak);
      expect(readFileSync(join(dir, 'batches.jsonl'), 'utf8')).not.toContain(SECRET);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('what the pipeline sends for the same rows', () => {
  const sentOf = ({ signal: _, deadlineAt: __, ...request }: WireRequest) => request;

  it('is what the runner sends, to the byte', async () => {
    const rows = [
      ...BATCH.rows,
      // A row the rules decide, which neither may send.
      row('three', 'Acme ZX4400 V2'),
      // An ordinary unknown row behind the opened ones: where the pipeline puts it is what counts.
      row('four', 'Acme Blender'),
    ];
    const w = new World();
    try {
      // The fake adapter reads the real clock for its deadline: the search's runs ahead of it.
      w.clock.ms = Date.now() + 24 * 60 * 60 * SEC;
      const urls = rows.map((_, i) => `https://shop-${i + 1}.example.ca/products/zx4400`);
      rows.forEach(({ listing }, i) => {
        const { title, brand, mpn, gtin, variant } = listing;
        const identifiers = { brand, mpn, gtin, sku: null, externalId: null };
        w.reads.set(urls[i] as string, [
          // Each read a second after the last, so that the read order is the rows' order.
          { delayMs: i * SEC, read: { title, identifiers, variant, sticker: 5_000 } },
        ]);
      });
      w.webAnswers.set(ASK.name, { outcome: { hits: hits('searxng:duckduckgo', ...urls) } });
      const reply = says(item('L1'), item('L2'), item('L3', 'unknown'));
      const fake = new FakeAdapter([reply], 'anthropic_messages');
      const models = createSearchModels({
        db: w.db,
        store: createSqliteRunStore({ db: w.db, now: w.clock.now, timers: w.timers }),
        endpointFor: (role) => (role === 'judge' ? endpoint(fake) : null),
        now: w.clock.now,
        timers: w.timers,
        log: () => {},
      });
      const asked: JudgeRequest[] = [];
      const service = w.build({
        modelsFor: (search) => {
          const steps = models(search);
          const judge = steps.judge;
          if (judge === undefined) throw new Error('no judge');
          return {
            ...steps,
            judge: (request) => {
              asked.push(request);
              return judge(request);
            },
          };
        },
      });
      const started = service.start({ input: ASK.name, intent: intentOf(ASK), origin: 'user' });
      if (!started.ok) throw new Error(started.code);
      await w.finish(started.searchRunId);

      const own = await lab([reply]);
      // The runner's rows are the ones the matcher leaves unknown, in read order.
      const left = rows.filter((r) => decide(ASK, r.listing).relation === 'unknown');
      expect(left.map((r) => decide(ASK, r.listing).rule === 'lenient_only')).toEqual([
        true,
        true,
        false,
      ]);
      await own.judge({ ...BATCH, rows: left });

      expect(asked).toHaveLength(1);
      expect(asked[0]?.intent).toEqual(intentOf(ASK));
      expect(asked[0]?.listings.map(({ listingId: _, ...l }) => l)).toEqual(
        left.map((r) => r.listing),
      );
      expect(fake.calls).toHaveLength(1);
      expect(own.fake.calls.map((c) => sentOf(c.request))).toEqual(
        fake.calls.map((c) => sentOf(c.request)),
      );
      expect(JSON.stringify(fake.calls[0]?.request.messages)).toContain('KJB220');
    } finally {
      w.dispose();
    }
  });
});

describe('the base URL of CLAUDE_API_URL', () => {
  it('is left to the service when it is unset or the same', () => {
    const bare = MESSAGES_BASE_URL.replace(/\/v1$/, '');
    for (const raw of [undefined, '', ' ', MESSAGES_BASE_URL, `${MESSAGES_BASE_URL}/`, bare]) {
      expect(baseUrlFrom(raw)).toBeUndefined();
    }
  });
  it('is given with its version path when it is another', () => {
    for (const raw of [
      'https://proxy.example/v1',
      'https://proxy.example/',
      'https://proxy.example',
    ]) {
      expect(baseUrlFrom(raw)).toBe('https://proxy.example/v1');
    }
  });
});
