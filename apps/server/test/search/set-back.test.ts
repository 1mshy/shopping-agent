// A machine's clock that is set back or forward during a search (P2-S13a). The world's clock and its
// timers are the true time here; the service reads a time of day that a test moves beside it, and
// is given the true time as its monotone source, as the runtime gives it `performance.now()`. The
// lines (L1 to L15) are those of the ruling, named where a test holds one.
import { schema } from '@agentic-dasher/db';
import type { FetchOutcome } from '@agentic-dasher/fetch';
import type { WireAdapter, WireRequest } from '@agentic-dasher/llm';
import { fakeReply } from '@agentic-dasher/llm/testing';
import { type StreamEvent, UNKNOWN_CAPABILITIES } from '@agentic-dasher/shared';
import { afterEach, describe, expect, it } from 'vitest';
import { createSqliteRunStore } from '../../src/runs/index.ts';
import { createSearchModels, type ModelEndpoint } from '../../src/search/model/index.ts';
import type { SearchServiceDeps, StreamSignal } from '../../src/search/types.ts';
import { flush } from '../scheduler/harness.ts';
import { hits, SEC, World } from './harness.ts';

const HOUR = 3_600 * SEC;
/** The set-backs L1 names: from 20 ms to an hour. */
const BACKS = [20, 2 * SEC, 60 * SEC, HOUR];
const ENGINE = 'searxng:duckduckgo';
const NAME = 'Acme ZX100';
const PAGE = 'https://a.example.ca/products/acme-zx100-case';
const SLOW = 'https://b.example.ca/products/acme-zx100';
/** The page states the asked MPN and its title names a part: the rules leave it to the judge. */
const READ = {
  title: 'Case for Acme ZX100',
  identifiers: { brand: 'Acme', mpn: 'ZX100', gtin: null, sku: null, externalId: null },
  sticker: 900,
};

let current: World | null = null;
afterEach(() => {
  current?.dispose();
  current = null;
});

/** A world whose service reads a movable time of day, with a web search, a read and a judge. */
function setUp(options: { deps?: Partial<SearchServiceDeps>; judgeMs?: number } = {}) {
  const w = new World();
  current = w;
  const day = { offset: 0 };
  const now = () => w.clock.ms + day.offset;
  const monotonic = () => w.clock.ms - 5_000_000;
  w.webAnswers.set(NAME, { delayMs: 1 * SEC, outcome: { hits: hits(ENGINE, PAGE) } });
  w.reads.set(PAGE, [{ delayMs: 1 * SEC, read: READ }]);
  const sent: WireRequest[] = [];
  const adapter: WireAdapter = {
    wire: 'anthropic_messages',
    call: async (_endpoint, request) => {
      sent.push(request);
      await w.wait({ delayMs: options.judgeMs ?? 1 * SEC });
      return {
        ok: true,
        reply: fakeReply(
          JSON.stringify({
            items: [
              { id: 'L1', relation: 'accessory_or_part', differingAttrs: [], reason: 'A case.' },
            ],
          }),
        ),
      };
    },
  };
  const judge: ModelEndpoint = {
    adapter,
    endpoint: {
      baseUrl: 'http://127.0.0.1:8080/v1',
      model: 'scripted',
      key: null,
      capabilities: {
        ...UNKNOWN_CAPABILITIES,
        supportsJsonSchema: 'yes',
        supportsTools: 'yes',
        supportsForcedToolChoice: 'yes',
        supportsStrictMode: 'yes',
      },
    },
    role: 'judge',
    prices: null,
    pricesIncomplete: false,
    breaker: { isOpen: () => false, recordSuccess: () => {}, recordFailure: () => {} },
  };
  const modelsFor = createSearchModels({
    db: w.db,
    store: createSqliteRunStore({ db: w.db, now, timers: w.timers }),
    endpointFor: (role) => (role === 'judge' ? judge : null),
    now,
    monotonic,
    timers: w.timers,
    log: (record) => w.logs.push(record),
  });
  const service = w.build({ now, monotonic, modelsFor, ...options.deps });
  const start = () => {
    const started = service.start({ input: NAME, origin: 'user' });
    if (!started.ok) throw new Error(started.code);
    return started.searchRunId;
  };
  return { w, service, start, sent, now, move: (ms: number) => (day.offset += ms) };
}

const ms = (iso: string | null | undefined) => Date.parse(iso as string);
const logged = (w: World) => w.logs.map((l) => l.event);

/** How a search ended, its result and its record, but for the day's time its price was read at. */
function outcome(w: World, id: number) {
  const row = w.run(id);
  return {
    status: row?.status,
    intent: row?.intent,
    coverage: row?.coverage,
    result: JSON.stringify(row?.result).replace(/"observedAt":"[^"]+"/g, ''),
    events: w.events(id).map((e: StreamEvent) => e.event),
    requests: w.requests.map((r) => r.url),
  };
}

/** The stored rows' instants in the wrong order (the search, its log, its model run and steps). */
function outOfOrder(w: World, id: number): string[] {
  const bad: string[] = [];
  const row = w.run(id);
  const start = ms(row?.createdAt);
  const after = (what: string, iso: string | null | undefined, from: number) => {
    if (!(ms(iso) >= from)) bad.push(`${what}: ${iso} before ${new Date(from).toISOString()}`);
  };
  after('end', row?.endedAt, start);
  let last = start;
  for (const e of w.db.orm.select().from(schema.searchEvent).all()) {
    if (e.searchRunId !== id) continue;
    after(`event ${e.seq}`, e.createdAt, last);
    last = ms(e.createdAt);
  }
  for (const r of w.db.orm.select().from(schema.run).all()) {
    after('run end', r.endedAt, ms(r.startedAt));
    for (const s of w.db.orm.select().from(schema.runStep).all()) {
      after('step', s.startedAt, ms(r.startedAt));
      after('step end', s.endedAt, ms(s.startedAt));
    }
  }
  return bad;
}

/** Each moment of the search of `setUp`, by the true time: the fan-out, the read, the judge. */
const MOMENTS = [
  ['at once', 0],
  ['in the web search', 500],
  ['in the read', 1_500],
  ['in the judge', 2_500],
] as const;

describe('a clock set back during a search', () => {
  it.each(BACKS.flatMap((back) => MOMENTS.map(([name, at]) => [back, name, at] as const)))(
    'L1, L2: by %i ms %s: it ends at the first try, with the result it has without',
    async (back, _, at) => {
      const plain = setUp();
      const without = plain.start();
      await plain.w.finish(without);
      const expected = outcome(plain.w, without);
      expect(expected.status).toBe('completed');
      expect(expected.result).toContain('"rulesOnly":false');
      plain.w.dispose();

      const { w, service, start, move } = setUp();
      const id = start();
      const heard: StreamSignal[] = [];
      service.subscribe(id, (signal) => heard.push(signal));
      await w.advance(at);
      move(-back);
      let settledAt = Number.NaN;
      const from = w.clock.ms;
      void service.settled(id).then(() => {
        settledAt = w.clock.ms;
      });
      await w.advance(3 * SEC);
      expect(settledAt).toBeLessThanOrEqual(from + 3 * SEC);
      expect(outcome(w, id)).toEqual(expected);
      expect(outOfOrder(w, id)).toEqual([]);
      expect(logged(w)).toEqual([]);
      // The stream's own two needs: the `end` in the table, and to be told of it.
      expect(w.events(id).at(-1)?.event).toBe('end');
      expect(heard.length).toBeGreaterThan(0);
      // Its model run has its step, its end and its totals.
      const [run] = w.db.orm.select().from(schema.run).all();
      expect(run).toMatchObject({ status: 'completed', turns: 1, inputTokens: 100 });
      expect(w.db.orm.select().from(schema.runStep).all()).toHaveLength(1);
    },
  );

  it.each(BACKS)(
    'L6: by %i ms, then cancelled: the cancel is stamped by its clock',
    async (back) => {
      const { w, service, start, move } = setUp();
      const id = start();
      await w.advance(1_500);
      move(-back);
      expect(service.cancel(id)).toEqual({ ok: true, status: 'running' });
      await w.advance(100);
      const row = w.run(id);
      expect(row?.status).toBe('cancelled');
      expect(ms(row?.cancelRequestedAt) - ms(row?.createdAt)).toBe(1_500);
      expect(ms(row?.endedAt) - ms(row?.createdAt)).toBe(1_500);
      expect(logged(w)).toEqual([]);
    },
  );

  it('L6: a search that waited for its turn is cancelled by its own clock too', async () => {
    const { w, service, start, move } = setUp({ deps: { limits: { maxSearches: 1 } } });
    const first = start();
    await w.advance(700);
    const second = start();
    await w.advance(300);
    move(-HOUR);
    expect(service.cancel(second)).toEqual({ ok: true, status: 'cancelled' });
    const row = w.run(second);
    expect(ms(row?.cancelRequestedAt) - ms(row?.createdAt)).toBe(300);
    expect(row?.status).toBe('cancelled');
    await w.finish(first);
    expect(logged(w)).toEqual([]);
  });

  it('L4: the next search starts at the time of day, whatever the last one had', async () => {
    const { w, start, move, now } = setUp({ deps: { limits: { maxSearches: 2 } } });
    const first = start();
    await w.advance(500);
    move(-HOUR);
    // Beside the one that is ahead, and after it.
    const second = start();
    expect(ms(w.run(second)?.createdAt)).toBe(now());
    await w.finish(first);
    await w.finish(second);
    expect(ms(w.run(first)?.endedAt)).toBeGreaterThan(now());
    const third = start();
    expect(ms(w.run(third)?.createdAt)).toBe(now());
    await w.finish(third);
    for (const id of [first, second, third]) expect(outOfOrder(w, id)).toEqual([]);
    // A read is dated by the day: a price outlives its search, whose lead must not.
    for (const o of w.db.orm.select().from(schema.priceObservation).all()) {
      expect(ms(o.observedAt)).toBeLessThanOrEqual(now());
    }
  });

  it('L7: without a clock change every stored time is the time of day', async () => {
    const { w, start } = setUp();
    const t0 = w.clock.ms;
    const id = start();
    await w.advance(3 * SEC);
    const row = w.run(id);
    expect(ms(row?.createdAt)).toBe(t0);
    expect(ms(row?.endedAt)).toBe(t0 + 3 * SEC);
    const [run] = w.db.orm.select().from(schema.run).all();
    expect([ms(run?.startedAt), ms(run?.endedAt)]).toEqual([t0 + 2 * SEC, t0 + 3 * SEC]);
  });

  it('L8: with no monotone source named, the last value is held', async () => {
    const w = new World();
    current = w;
    let offset = 0;
    const service = w.build({ now: () => w.clock.ms + offset });
    const started = service.start({ input: NAME, origin: 'user' });
    if (!started.ok) throw new Error(started.code);
    offset = -HOUR;
    await w.finish(started.searchRunId);
    const row = w.run(started.searchRunId);
    expect(row?.status).toBe('completed');
    expect(row?.endedAt).toBe(row?.createdAt);
    expect(logged(w)).toEqual([]);
  });
});

describe('the deadline of a search whose clock moves', () => {
  it.each(BACKS)(
    'L3: set back by %i ms, a read that hangs is cut at 40 s of true time',
    async (back) => {
      const { w, service, start, move } = setUp();
      w.reads.set(PAGE, [{ hang: true, read: READ }]);
      const from = w.clock.ms;
      const id = start();
      await w.advance(2 * SEC);
      move(-back);
      let endedAt = Number.NaN;
      void service.settled(id).then(() => {
        endedAt = w.clock.ms;
      });
      await w.advance(60 * SEC);
      expect(endedAt - from).toBe(40 * SEC);
      const row = w.run(id);
      expect(ms(row?.endedAt) - ms(row?.createdAt)).toBe(40 * SEC);
    },
  );

  it('L3: a jump forward past the deadline cuts it, as it always did', async () => {
    const { w, start, move, sent } = setUp();
    const id = start();
    await w.advance(1_500);
    move(HOUR);
    await w.advance(1 * SEC);
    expect(w.run(id)?.status).toBe('completed');
    // The read that came back after the jump was past the cut, so no judge was asked.
    expect(sent).toHaveLength(0);
  });

  it.each([
    ['back, forward, back again', [-HOUR, HOUR, -2 * SEC]],
    ['forward, then back', [5 * SEC, -5 * SEC, 0]],
    ['back twice', [-60 * SEC, -HOUR, 0]],
  ] as const)('L14: moved %s: whole, and cut no later than 40 s', async (_, moves) => {
    const { w, service, start, move } = setUp();
    w.webAnswers.set(NAME, { outcome: { hits: hits(ENGINE, PAGE, SLOW) } });
    w.reads.set(SLOW, [{ hang: true, read: READ }]);
    const from = w.clock.ms;
    const id = start();
    let endedAt = Number.NaN;
    void service.settled(id).then(() => {
      endedAt = w.clock.ms;
    });
    for (const by of moves) {
      await w.advance(700);
      move(by);
    }
    await w.advance(60 * SEC);
    expect(endedAt - from).toBeLessThanOrEqual(40 * SEC);
    expect(endedAt - from).toBeGreaterThanOrEqual(35 * SEC);
    expect(w.run(id)?.status).toBe('completed');
    expect(outOfOrder(w, id)).toEqual([]);
    expect(logged(w)).toEqual([]);
  });

  it('L5: sources and the judge are handed the deadline as the machine has it', async () => {
    const { w, start, move, sent } = setUp();
    const t0 = w.clock.ms;
    const id = start();
    await w.advance(0);
    // Asked before the change: the search's own deadline, less the margin for its report.
    expect(w.webCalls[0]?.deadline).toBe(t0 + 39 * SEC);
    move(-HOUR);
    await w.finish(id);
    const read = w.requests.find((r) => r.url === PAGE);
    expect(read?.deadline).toBe(t0 + 40 * SEC - HOUR + 1);
    // The judge has 20 s from its start, 2 s in, on a run clock that began after the change.
    expect(sent[0]?.deadlineAt).toBe(t0 + 22 * SEC - HOUR);
  });

  it('L5: the Catalog, its ticket, the web and a shop’s own search are handed it as the machine has it', async () => {
    const w = new World();
    current = w;
    let offset = 0;
    const now = () => w.clock.ms + offset;
    w.catalogLeads([]);
    w.directoryStores = [{ storeId: 900, host: 'c.example.ca', marketPrefix: '' }];
    const service = w.build({
      now,
      monotonic: w.clock.now,
      catalog: w.catalog(now),
    });
    const t0 = w.clock.ms;
    const started = service.start({ input: NAME, origin: 'user' });
    if (!started.ok) throw new Error(started.code);
    offset = -HOUR;
    await w.finish(started.searchRunId);
    // A ticket for an hour and 40 s is refused by its issuer, which reads the machine's clock too.
    expect(logged(w)).toEqual([]);
    expect(w.catalogSent.map((c) => c.deadline)).toEqual([t0 + 39 * SEC - HOUR + 1]);
    expect(w.webCalls.length).toBeGreaterThan(0);
    for (const c of w.webCalls) expect(c.deadline).toBe(t0 + 39 * SEC - HOUR + 1);
    const shop = w.requests.filter((r) => r.url === 'directory:c.example.ca');
    expect(shop.map((r) => r.deadline)).toEqual([t0 + 40 * SEC - HOUR + 1]);
  });

  it('a read that ran out of time just before the deadline is cut, set back or not', async () => {
    const ends = [];
    for (const back of [0, HOUR]) {
      const { w, start, move } = setUp();
      // Asked at 1 s; its own timer fires 3 ms before the search's.
      w.reads.set(PAGE, [{ delayMs: 39 * SEC - 3, fail: 'timeout' }]);
      const id = start();
      await w.advance(2 * SEC);
      move(-back);
      await w.finish(id);
      ends.push(w.coverage(id).filter((s) => s.kind === 'store'));
      w.dispose();
    }
    expect(ends[0]).toMatchObject([{ host: 'a.example.ca', timedOut: true }]);
    expect(ends[1]).toEqual(ends[0]);
  });

  it('a read’s own 429 is still why it failed, set back or not', async () => {
    const ends = [];
    for (const back of [0, HOUR]) {
      const outcomes: FetchOutcome[] = [
        { kind: 'rate_limited', rung: 'http', retryAfterMs: 60 * SEC },
        { kind: 'refused_by_policy', rung: 'http', reason: 'host_limit' },
      ];
      const { w, start, move } = setUp({
        deps: {
          fetcher: {
            get: async () => {
              const outcome = outcomes.shift() as FetchOutcome;
              const closedBy = outcome.kind === 'refused_by_policy' ? 'pacing' : undefined;
              return {
                outcome,
                response: null,
                robots: null,
                closedUntil: null,
                ...(closedBy ? { closedBy } : {}),
              };
            },
          },
          readListing: async ({ url }, _readers, context) => {
            await context.get({ url, rung: 'http' });
            const { outcome } = await context.get({ url, rung: 'http' });
            return {
              kind: 'failed',
              reason: 'fetch_failed',
              detail: 'scripted',
              fetch: outcome,
              methods: [],
              candidates: [],
            };
          },
        },
      });
      const id = start();
      await w.advance(500);
      move(-back);
      await w.finish(id);
      ends.push(w.coverage(id).filter((s) => s.kind === 'store'));
      w.dispose();
    }
    expect(ends[0]).toMatchObject([{ host: 'a.example.ca', readFailures: ['rate_limited'] }]);
    expect(ends[1]).toEqual(ends[0]);
  });

  it('L3: the judge has what is left of the search, not that and the set-back', async () => {
    const { w, service, start, move } = setUp({ judgeMs: 10 * HOUR });
    // The read takes 30 s, so the judge has 9 of its 20.
    w.reads.set(PAGE, [{ delayMs: 30 * SEC, read: READ }]);
    const from = w.clock.ms;
    const id = start();
    await w.advance(5 * SEC);
    move(-HOUR);
    let endedAt = Number.NaN;
    void service.settled(id).then(() => {
      endedAt = w.clock.ms;
    });
    await w.advance(60 * SEC);
    // The deadline, and the second the harness waits for an adapter that ignores it.
    expect(endedAt - from).toBeLessThanOrEqual(41 * SEC);
    expect(outOfOrder(w, id)).toEqual([]);
  });
});

describe('ends that wait', () => {
  it('L15: an end refused for another reason is retried, with the time it was decided', async () => {
    const { w, service, start, move } = setUp();
    const id = start();
    await w.advance(2_500);
    move(-60 * SEC);
    w.readOnly(true);
    await w.advance(1 * SEC);
    expect(logged(w)).toContain('search_end_retry');
    expect(w.run(id)?.status).toBe('running');
    w.readOnly(false);
    await w.advance(5 * SEC);
    await service.settled(id);
    const row = w.run(id);
    expect(row?.status).toBe('completed');
    expect(ms(row?.endedAt) - ms(row?.createdAt)).toBe(3 * SEC);
  });

  it('L12: a row a set-back left stuck is cleared by a restart', async () => {
    const { w, start, move } = setUp();
    // As a process before this clock left it: open, its end refused, and the process gone.
    const id = start();
    await w.advance(100);
    move(-HOUR);
    const next = w.build({ now: () => w.clock.ms - HOUR });
    expect(next.recover()).toBe(1);
    const row = w.run(id);
    expect(row?.status).toBe('failed');
    expect(ms(row?.endedAt)).toBeGreaterThanOrEqual(ms(row?.createdAt));
    await flush();
  });
});
