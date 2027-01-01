// One batch through the server's judge step on the scripted adapter: no network.

import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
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
import { KEY_FILE_NAME } from '../../../apps/server/src/secrets/index.ts';
import { hits, SEC, World } from '../../../apps/server/test/search/harness.ts';
import { openDatabase } from '../../../packages/db/src/index.ts';
import { KeyLeak } from '../../search/lib/secret.ts';
import { unreplied } from '../lib/attempts.ts';
import { appendLine } from '../lib/files.ts';
import type { Batch } from '../lib/plan.ts';
import { repliesBySize } from '../lib/report.ts';
import { type Ask, intentOf, type Listing } from '../lib/rows.ts';
import { openSelection } from '../lib/selection.ts';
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
      promptVersions: ['search-judge-2'],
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

describe('the folder of a lab, which holds the key', () => {
  async function opened(onEndpoint: () => void, closeFails = false) {
    let folder = '';
    const made = await openLab({
      endpointFor: () => {
        onEndpoint();
        return endpoint(new FakeAdapter([], 'anthropic_messages'));
      },
      model: 'fake-model',
      clean: (text) => text,
      prepare: async (template, dir) => {
        folder = dir;
        const close = template.close;
        template.close = () => {
          close();
          if (closeFails) throw new Error('it did not close');
        };
        return {
          probeNanos: null,
          endpoint: { prices: null, capabilities: UNKNOWN_CAPABILITIES },
        };
      },
    });
    expect(existsSync(folder)).toBe(true);
    return { lab: made, folder };
  }

  it('is gone once the lab is closed, and a second close does nothing', async () => {
    const { lab, folder } = await opened(() => {});
    lab.close();
    expect(existsSync(folder)).toBe(false);
    expect(() => lab.close()).not.toThrow();
  });

  it('is gone when a database throws as it closes, and the failure is told', async () => {
    const { lab, folder } = await opened(() => {}, true);
    expect(() => lab.close()).toThrow('it did not close');
    expect(existsSync(folder)).toBe(false);
    expect(() => lab.close()).not.toThrow();
  });

  it('is gone when one database throws as it closes and a batch has another open', async () => {
    let told: unknown = null;
    let left: boolean | null = null;
    const { lab, folder } = await opened(() => {
      if (left !== null) return;
      try {
        lab.close();
      } catch (error) {
        told = error;
      }
      left = existsSync(folder);
    }, true);
    await lab.judge(BATCH).catch(() => {});
    expect(left).toBe(false);
    expect(told).toMatchObject({ message: 'it did not close' });
  });

  it('loses its key even where a database stays open', async () => {
    const { lab, folder } = await opened(() => {});
    writeFileSync(join(folder, KEY_FILE_NAME), 'made up');
    const held = openDatabase(join(folder, 'held.db'));
    try {
      lab.close();
    } catch {
      // Windows keeps a folder with an open database in it.
    }
    expect(existsSync(join(folder, KEY_FILE_NAME))).toBe(false);
    held.close();
    rmSync(folder, { recursive: true, force: true });
  });

  it('is gone when the lab is closed in the middle of a batch', async () => {
    let left: boolean | null = null;
    const { lab, folder } = await opened(() => {
      if (left !== null) return;
      lab.close();
      left = existsSync(folder);
    });
    await lab.judge(BATCH).catch(() => {});
    expect(left).toBe(false);
  });
});

describe('the replies of a run, by batch size', () => {
  const cut: FakeStep = {
    reply: fakeReply(`{"items":[${JSON.stringify(item('L1'))},{"id":"L2","rel`, {
      stop: { kind: 'truncated', limit: 'max_output_tokens' },
    }),
  };
  const bad: FakeStep = { reply: fakeReply('I would rather not say.') };
  const lost: FakeStep = { failure: wireFailure('aborted') };
  const one: Batch = { ...BATCH, rows: BATCH.rows.slice(0, 1) };
  const nothing = {
    reasked: 0,
    failed: 0,
    callFailed: 0,
    truncated: 0,
    repaired: 0,
    partial: 0,
    missing: 0,
  };
  const lineOf = async (batch: Batch, ...steps: FakeStep[]) =>
    repliesBySize([await (await lab(steps)).judge(batch)])[0];

  it('counts a whole reply as nothing lost', async () => {
    expect(await lineOf(BATCH, says(item('L1'), item('L2')))).toEqual({
      ...{ size: 2, batches: 1, rows: 2 },
      ...nothing,
    });
  });

  it('counts a repair that filled the gap, and one that did not', async () => {
    const filled = await lineOf(BATCH, says(item('L1')), says(item('L2')));
    expect(filled).toMatchObject({ ...nothing, repaired: 1 });
    const left = await lineOf(BATCH, says(item('L1')), says(item('L1')));
    expect(left).toMatchObject({ ...nothing, repaired: 1, partial: 1, missing: 1 });
  });

  it('counts a truncated reply, whose cut rows no second call asks for', async () => {
    const line = await lineOf(BATCH, cut);
    expect(line).toMatchObject({ ...nothing, truncated: 1, partial: 1, missing: 1 });
  });

  it('counts a batch without any verdict, and tells a failed call from an invalid reply', async () => {
    const all = { failed: 1, missing: 2 };
    expect(await lineOf(BATCH, bad, bad)).toMatchObject({ ...nothing, ...all, repaired: 1 });
    expect(await lineOf(BATCH, lost)).toMatchObject({ ...nothing, ...all, callFailed: 1 });
  });

  it('keeps the sizes apart, the smallest first', async () => {
    const { judge } = await lab([lost, says(item('L1')), says(item('L1'), item('L2'))]);
    const records = [await judge(BATCH), await judge(one), await judge(BATCH)];
    expect(repliesBySize(records)).toEqual([
      { ...nothing, size: 1, batches: 1, rows: 1 },
      { ...nothing, size: 2, batches: 2, rows: 4, failed: 1, callFailed: 1, missing: 2 },
    ]);
  });
});

describe('a batch that may be asked once more', () => {
  const bad: FakeStep = { reply: fakeReply('I would rather not say.') };
  const cut: FakeStep = {
    reply: fakeReply('{"items":[{"id":"L1","rel', {
      stop: { kind: 'truncated', limit: 'max_output_tokens' },
    }),
  };
  const refused: FakeStep = {
    reply: fakeReply('', { stop: { kind: 'refusal', category: null, explanation: null } }),
  };
  const fails = (kind: Parameters<typeof wireFailure>[0]): FakeStep => ({
    failure: { ...wireFailure(kind), retryable: false },
  });
  it.each<[string, boolean, FakeStep[]]>([
    ['a network failure', true, [fails('network')]],
    ['a server error', true, [fails('server_error')]],
    ['a rate limit', true, [fails('rate_limited')]],
    ['a timeout', true, [fails('timeout')]],
    ['two invalid replies', false, [bad, bad]],
    ['an invalid reply whose repair failed', false, [bad, fails('network')]],
    ['a reply cut before its first item', false, [cut]],
    ['a refusal of the model', false, [refused]],
    ['a row the reply missed twice', false, [says(item('L1')), says(item('L1'))]],
  ])('%s: %s', async (_, again, steps) => {
    const { judge } = await lab(steps);
    expect(unreplied(await judge(BATCH))).toBe(again);
  });

  it('a call the harness did not make, since the breaker was open', async () => {
    const fake = new FakeAdapter([], 'anthropic_messages');
    const open = { isOpen: () => true, recordSuccess: () => {}, recordFailure: () => {} };
    const opened = await openLab({
      endpointFor: () => ({ ...endpoint(fake), breaker: open }),
      model: 'fake-model',
      clean: (text) => text,
    });
    labs.push(opened);
    const r = await opened.judge(BATCH);
    expect(fake.calls).toHaveLength(0);
    expect(unreplied(r)).toBe(true);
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
      // The runner's rows, as its plan takes them: chosen and put in order by the search itself.
      const search = openSelection();
      const ids = await search.select(ASK, rows).finally(() => search.close());
      expect([...ids].sort()).toEqual(['four', 'one', 'two']);
      const left = ids.flatMap((id) => rows.filter((r) => r.id === id));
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
