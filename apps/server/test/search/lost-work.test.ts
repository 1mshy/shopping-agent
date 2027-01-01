// P2-F7: what a search's record says of work that gave nothing: a model step the deadline cut or
// that failed (the coverage record's `modelSteps`), and a store read whose request gave no page
// (the `store_read` block's `failed` and its reason, the store's `readFailures`). S§5.6.
import { type Fetcher, TIMEOUT_CODE, TOO_MANY_REDIRECTS } from '@agentic-dasher/fetch';
import {
  CoverageRecord,
  type FetchOutcome,
  foldStream,
  type PlannerOutput,
  STORE_READ_FAILURES,
  type StreamBlock,
} from '@agentic-dasher/shared';
import { afterEach, describe, expect, it } from 'vitest';
import type { ModelSteps } from '../../src/search/types.ts';
import type { ReadListingFn } from '../../src/sweep/check.ts';
import { hits, SEC, T0, World } from './harness.ts';

const ENGINE = 'searxng:duckduckgo';
const A = 'https://a.example.ca/products/acme-zx100';
const B = 'https://b.example.ca/products/acme-zx100-case';
const IDS = { brand: 'Acme', mpn: 'ZX100', gtin: null, sku: null, externalId: null };

const PLAN: PlannerOutput = {
  intent: {
    kind: 'exact',
    name: 'Acme ZX100',
    brand: null,
    model: null,
    mustHave: [],
    substitutes: [],
    conditions: ['new'],
    packQuantity: null,
    fulfilment: ['delivery'],
  },
  queries: ['one', 'two', 'three'],
};
const never = () => new Promise<never>(() => {});
const fails = async (): Promise<never> => {
  throw new Error('scripted');
};

let w: World;
afterEach(() => w.dispose());

/** The run's coverage as stored, checked to be the record its log's block and `end` carry too. */
function recordOf(id: number): CoverageRecord {
  const folded = foldStream(w.events(id));
  if (!folded.ok) throw new Error(folded.error);
  const stored = CoverageRecord.parse(w.run(id)?.coverage);
  expect(folded.end?.coverage).toEqual(stored);
  for (const b of folded.blocks) if (b.type === 'coverage') expect(b.coverage).toEqual(stored);
  return stored;
}

describe('a model step that gave no answer', () => {
  const answering: Required<Omit<ModelSteps, 'recall'>> = {
    interpret: async () => PLAN,
    judge: async ({ listings }) =>
      listings.map(({ listingId }) => ({ listingId, relation: 'accessory_or_part' })),
    summarise: async () => [{ kind: 'text', text: 'Checked.' }],
  };

  async function run(
    models: ModelSteps,
    during: (id: number) => Promise<void> = async () => {},
    extra: Parameters<World['build']>[0] = {},
  ) {
    w = new World();
    w.webAnswers.set('Acme ZX100', { outcome: { hits: hits(ENGINE, A, B) } });
    w.reads.set(A, [{ read: { title: 'Acme ZX100', sticker: 5_000 } }]);
    // The page states the asked MPN, and its title names a part: tiers 1-2 leave it unknown.
    w.reads.set(B, [{ read: { title: 'Case for Acme ZX100', identifiers: IDS, sticker: 900 } }]);
    const svc = w.build({ ...extra, models });
    const started = svc.start({ input: 'Acme ZX100', origin: 'user' });
    if (!started.ok) throw new Error('not started');
    await during(started.searchRunId);
    await w.finish(started.searchRunId);
    return { row: w.run(started.searchRunId), record: recordOf(started.searchRunId) };
  }
  const relations = (row: ReturnType<World['run']>) => {
    const stored = row?.result as {
      result: { groups: Record<string, { host: string; relation: string }[]>; apart: [] };
    } | null;
    if (stored == null) throw new Error('no result');
    const { result } = stored;
    const rows = [...Object.values(result.groups).flat(), ...result.apart];
    return Object.fromEntries(rows.map((r) => [r.host, r.relation]));
  };

  it('2c: every step answers: no entry, and no key the record did not have', async () => {
    const { row, record } = await run(answering);
    expect(relations(row)['b.example.ca']).toBe('accessory_or_part');
    expect(Object.keys(record)).toEqual(['sources']);
    const store = record.sources.find((s) => s.kind === 'store');
    expect(Object.keys(store ?? {})).toEqual([
      'kind',
      'host',
      'storeId',
      'enabled',
      'attempted',
      'completed',
      'walled',
      'timedOut',
      'foundUnverified',
      'verified',
    ]);
  });

  it('no step is configured: no entry', async () => {
    expect((await run({})).record).not.toHaveProperty('modelSteps');
  });

  it('2a: an interpret call that hangs to the deadline is named cut, and the rules go on', async () => {
    const { row, record } = await run({ interpret: never });
    expect(record.modelSteps).toEqual([{ step: 'interpret', ended: 'cut' }]);
    expect(row).toMatchObject({ status: 'completed', intent: { name: 'Acme ZX100', brand: null } });
    expect(row?.result).toMatchObject({ kind: 'ranked', rulesOnly: true });
  });

  it('2b: a judge that hangs is named cut; its rows stay as the rules left them', async () => {
    const { row, record } = await run({ ...answering, judge: never });
    // The summary comes after it, and the deadline left it no time.
    expect(record.modelSteps).toEqual([
      { step: 'judge', ended: 'cut' },
      { step: 'summary', ended: 'cut' },
    ]);
    expect(row).toMatchObject({ status: 'completed', result: { rulesOnly: true } });
    expect(relations(row)).toEqual({ 'a.example.ca': 'exact', 'b.example.ca': 'unknown' });
  });

  it('a judge the deadline left no time is cut, when it had something to decide', async () => {
    const slow = { delayMs: 60 * SEC, read: { title: 'Acme ZX100', sticker: 5_000 } };
    for (const [read, want] of [
      [{ title: 'Case for Acme ZX100', identifiers: IDS, sticker: 900 }, 'cut'],
      [{ title: 'Acme ZX100', sticker: 900 }, 'cut'],
      [{ title: 'Acme ZX100', identifiers: IDS, sticker: 900 }, null],
    ] as const) {
      const { record } = await run({ judge: answering.judge }, async () => {
        w.reads.set(A, [slow]);
        w.reads.set(B, [{ read }]);
      });
      expect(record.modelSteps ?? null).toEqual(want && [{ step: 'judge', ended: want }]);
      w.dispose();
    }
    w = new World();
  });

  it('a summary the deadline left no time to start is cut', async () => {
    const { record } = await run({ summarise: answering.summarise }, async () => {
      w.reads.set(B, [{ hang: true, fail: 'no_price' }]);
    });
    expect(record.modelSteps).toEqual([{ step: 'summary', ended: 'cut' }]);
  });

  it.each<[string, ModelSteps, string]>([
    ['throws', { interpret: fails }, 'interpret'],
    ['is absent', { interpret: async () => null }, 'interpret'],
    ['is refused', { interpret: async () => ({}) as PlannerOutput }, 'interpret'],
    ['throws', { judge: fails }, 'judge'],
    ['is absent', { judge: async () => null }, 'judge'],
    ['throws', { summarise: fails }, 'summary'],
    ['is absent', { summarise: async () => null }, 'summary'],
    ['is refused', { summarise: async () => [{ kind: 'text', text: '3 shops' }] }, 'summary'],
  ])('a step that %s is named failed: %o', async (_, models, step) => {
    const { row, record } = await run(models);
    expect(record.modelSteps).toEqual([{ step, ended: 'failed' }]);
    expect(row?.status).toBe('completed');
  });

  it('a step that gives up as the deadline comes is cut, not failed', async () => {
    const late = async () => {
      // Its own timer, at the same moment as the search's and before it.
      w.clock.ms += 40 * SEC;
      return null;
    };
    const { record } = await run({ interpret: late });
    expect(record.modelSteps).toEqual([{ step: 'interpret', ended: 'cut' }]);
  });

  it('2d: a cancel cuts the step in flight, and the status says it was a cancel', async () => {
    const { row, record } = await run({ interpret: never }, async (id) => {
      await w.advance(SEC);
      w.service?.cancel(id);
    });
    expect(row?.status).toBe('cancelled');
    expect(record.modelSteps).toEqual([{ step: 'interpret', ended: 'cut' }]);
  });

  it('a search that crashed still names it', async () => {
    // The directory's failure handling itself throws (its log sink fails), outside every arm.
    const { row, record } = await run({ interpret: fails }, undefined, {
      directory: {
        stores: () => {
          throw new Error('scripted');
        },
        search: never,
      },
      log: ({ event }) => {
        if (event === 'directory_failed') throw new Error('log sink failed');
      },
    });
    expect(row?.status).toBe('failed');
    expect(record.modelSteps).toEqual([{ step: 'interpret', ended: 'failed' }]);
  });
});

describe('a store read whose request gave no page', () => {
  type Answer = FetchOutcome | 'no_price' | 'too_much_work' | 'throws' | 'hangs' | 'priced';
  const page = (i: number) => `https://s${i}.example.ca/products/widget-pro`;
  const http = { rung: 'http' } as const;
  const network = (code: string): FetchOutcome => ({ kind: 'network_error', ...http, code });

  const hostLimit: FetchOutcome = { kind: 'refused_by_policy', ...http, reason: 'host_limit' };

  /**
   * One search that reads one page per answer; each read's block and its store's entry. A scripted
   * answer is what the read's one request was answered, through the run's own fetcher.
   */
  async function reads(answers: readonly Answer[], url = page, during: () => void = () => {}) {
    w = new World();
    const urls = answers.map((_, i) => url(i));
    w.webAnswers.set('Widget Pro', { outcome: { hits: hits(ENGINE, ...urls) } });
    const readListing: ReadListingFn = async (request, readers, context) => {
      const answer = answers[urls.indexOf(request.url)];
      if (answer === 'throws') throw new Error('scripted');
      if (answer === 'hangs') return never();
      if (answer === 'priced') {
        w.reads.set(request.url, [{ read: { title: 'Widget Pro', sticker: 1_000 } }]);
      }
      if (answer === 'too_much_work') w.reads.set(request.url, [{ fail: answer }]);
      if (typeof answer === 'string' || answer === undefined) {
        return w.readListing(request, readers, context);
      }
      await context.get({ url: request.url, rung: 'http' });
      // Once the run waits for this read.
      await Promise.resolve();
      during();
      const detail = 'the page https://secret.example/path said "Access denied"';
      const none = { detail, methods: [], candidates: [] };
      return { kind: 'failed', reason: 'fetch_failed', fetch: answer, ...none };
    };
    const fetcher: Fetcher = {
      get: async (request) => {
        const seen = await w.fetcher.get(request);
        const answer = answers[urls.indexOf(request.url)];
        return typeof answer === 'object' ? { ...seen, outcome: answer } : seen;
      },
    };
    const started = w
      .build({ readListing, fetcher })
      .start({ input: 'Widget Pro', origin: 'user' });
    if (!started.ok) throw new Error('not started');
    await w.finish(started.searchRunId);
    const id = started.searchRunId;
    const record = recordOf(id);
    const folded = foldStream(w.events(id));
    const blocks: StreamBlock[] = folded.ok ? folded.blocks : [];
    return {
      id,
      ended: urls.map((u) => {
        const b = blocks.find((x) => x.type === 'store_read' && x.url === u);
        return b?.type === 'store_read' ? [b.state, b.failure ?? null] : null;
      }),
      stores: urls.map((u) =>
        record.sources.find((s) => s.kind === 'store' && s.host === new URL(u).hostname),
      ),
    };
  }

  const FAILED: [string, Answer, (typeof STORE_READ_FAILURES)[number]][] = [
    ['3a, a timeout', network(TIMEOUT_CODE), 'timed_out'],
    ['3b, a connection reset', network('ECONNRESET'), 'network_error'],
    ['3c, a 404', { kind: 'not_found', ...http }, 'not_found'],
    ['3c, a 500', { kind: 'server_error', ...http }, 'server_error'],
    ['M1, a 451', network('HTTP_451'), 'http_error'],
    ['M1, a 302 that names no address', network('HTTP_302'), 'http_error'],
    ['M1, redirects without end', network(TOO_MANY_REDIRECTS), 'http_error'],
    ['a 429', { kind: 'rate_limited', ...http, retryAfterMs: null }, 'rate_limited'],
    ['a 401', { kind: 'login_required', ...http }, 'login_required'],
    ['a 402', { kind: 'payment_required', ...http }, 'payment_required'],
    ['an empty answer', { kind: 'empty', ...http }, 'empty'],
    ['an answer with no page', { kind: 'ok', ...http }, 'empty'],
    [
      'a refusal of the guard',
      { kind: 'refused_by_policy', ...http, reason: 'private_address' },
      'refused_by_policy',
    ],
    ['a reader that threw', 'throws', 'reader_error'],
    ['P2-W3b, a page refused for the work it asks', 'too_much_work', 'too_much_work'],
  ];

  it.each(FAILED)('%s ends failed, with its reason', async (_, answer, reason) => {
    const { id, ended, stores } = await reads([answer]);
    expect(ended).toEqual([['failed', reason]]);
    expect(stores[0]).toMatchObject({
      attempted: true,
      completed: false,
      walled: false,
      timedOut: reason === 'timed_out',
      readFailures: [reason],
    });
    // The reason is a code: nothing the reader or the page said is kept.
    expect(w.rawEvents(id)).not.toContain('denied');
  });

  // L1: which of two timers at one moment fires first says nothing; the clock does.
  it.each([
    [40 * SEC, 'cut', null],
    [40 * SEC + 300, 'cut', null],
    // A timer may fire a hair before the wall clock says so.
    [40 * SEC - 1, 'cut', null],
    [40 * SEC - 5, 'cut', null],
    [40 * SEC - 6, 'failed', 'timed_out'],
    [5 * SEC, 'failed', 'timed_out'],
  ])('L1: a read that timed out %i ms into the search ends %s', async (at, state, reason) => {
    const { id, ended, stores } = await reads([network(TIMEOUT_CODE)], page, () => {
      w.clock.ms = Date.parse(T0) + at;
    });
    expect(ended).toEqual([[state, reason]]);
    expect(stores[0]).toMatchObject({ completed: false, timedOut: true });
    if (reason === null) expect(stores[0]).not.toHaveProperty('readFailures');
    expect(w.run(id)?.status).toBe('completed');
  });

  // P2-F7-f1 M2: a read still waiting for its host's turn has a timer of its own for that moment.
  it.each([
    [40 * SEC + 300, 'cut', null],
    [40 * SEC, 'cut', null],
    [40 * SEC - 5, 'cut', null],
    [40 * SEC - 6, 'failed', 'refused_by_policy'],
    [5 * SEC, 'failed', 'refused_by_policy'],
  ])(
    'M2: a read our own pacing refused %i ms into the search ends %s',
    async (at, state, reason) => {
      const { ended, stores } = await reads([hostLimit], page, () => {
        w.clock.ms = Date.parse(T0) + at;
      });
      expect(ended).toEqual([[state, reason]]);
      expect(stores[0]).toMatchObject({ completed: false, timedOut: reason === null });
      if (reason === null) expect(stores[0]).not.toHaveProperty('readFailures');
    },
  );

  it('M2: a refusal that is no wait keeps its reason, however late', async () => {
    const robots: FetchOutcome = { kind: 'refused_by_policy', ...http, reason: 'robots' };
    const { ended } = await reads([robots], page, () => {
      w.clock.ms = Date.parse(T0) + 40 * SEC - 5;
    });
    expect(ended).toEqual([['failed', 'refused_by_policy']]);
  });

  it.each<[string, FetchOutcome]>([
    ['not_found', { kind: 'not_found', ...http }],
    ['network_error', network('ECONNRESET')],
  ])('L1: any other end that comes as late keeps its own reason, %s', async (reason, answer) => {
    const { ended } = await reads([answer], page, () => {
      w.clock.ms = Date.parse(T0) + 40 * SEC;
    });
    expect(ended).toEqual([['failed', reason]]);
  });

  it('reaches every reason there is', () => {
    // The one left takes a shop's answers about a currency: only-pasted.test.ts.
    const here = new Set([...FAILED.map(([, , reason]) => reason), 'currency_not_given']);
    expect([...here].sort()).toEqual([...STORE_READ_FAILURES].sort());
  });

  it('3d and 3e: a page with no price, a wall, a cut and a price are as they were', async () => {
    const wall: FetchOutcome = { kind: 'wall', ...http, vendor: 'akamai', mode: 'challenge' };
    const { ended, stores } = await reads(['no_price', wall, 'hangs', 'priced']);
    expect(ended).toEqual([
      ['no_price', null],
      ['walled', null],
      ['cut', null],
      ['priced', null],
    ]);
    for (const s of stores) expect(s).not.toHaveProperty('readFailures');
  });

  it('a store’s reasons are each there once, in the order of the vocabulary', async () => {
    const one = (i: number) => `https://s.example.ca/products/widget-pro-${i}`;
    const { ended, stores } = await reads([network('ECONNRESET'), network(TIMEOUT_CODE)], one);
    expect(ended).toEqual([
      ['failed', 'network_error'],
      ['failed', 'timed_out'],
    ]);
    expect(stores[0]).toMatchObject({ readFailures: ['timed_out', 'network_error'] });
    w.dispose();
    const same = await reads([network('ECONNRESET'), network('ECONNREFUSED')], one);
    expect(same.stores[0]).toMatchObject({ readFailures: ['network_error'] });
  });
});
