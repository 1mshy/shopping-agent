// Points 2, 3 and 11 of P2-6a2, at the composition root (apps/server/src/runtime.ts): the Catalog
// door is claimed on the fetcher createFetcher made (before the session-drop wrapper), the Catalog
// source and its issuer go to the search-run service alone, the sweep and the jobs get neither a
// web search nor an issuer, and the web-search cache is purged by an hourly job.
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { schema } from '@agentic-dasher/db';
import { claimGlobalCatalogDoor, type ExchangeContext } from '@agentic-dasher/fetch';
import { EndpointKey } from '@agentic-dasher/llm';
import { FakeAdapter, fakeReply } from '@agentic-dasher/llm/testing';
import { UNKNOWN_CAPABILITIES } from '@agentic-dasher/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createRuntime, JOB_NAMES, type Runtime } from '../../src/runtime.ts';
import { SEARCH_CACHE_PURGE_JOB_NAME } from '../../src/search/index.ts';
import type { EndpointFor } from '../../src/search/model/index.ts';
import { createSecretBox } from '../../src/secrets/index.ts';
import { advanceBy, FakeClock, FakeTimers, flush } from '../scheduler/harness.ts';
import { CA, TempDb } from '../sweep/harness.ts';

const MIN = 60_000;

describe('the composition root', () => {
  let tmp: TempDb;
  let clock: FakeClock;
  let timers: FakeTimers;
  let runtime: Runtime | undefined;
  let opened: { context: ExchangeContext; savedRuns: number }[];
  let jobContexts: string[][];

  beforeEach(() => {
    tmp = new TempDb();
    clock = new FakeClock('2026-12-08T10:00:00.000Z');
    timers = new FakeTimers(clock);
    opened = [];
    jobContexts = [];
  });
  afterEach(async () => {
    await runtime?.stop();
    runtime = undefined;
    tmp.dispose();
  });

  function build(search: { endpointFor?: EndpointFor } = {}): Runtime {
    runtime = createRuntime({
      db: tmp.db,
      dataDir: tmp.dir,
      secrets: createSecretBox(new Uint8Array(32).fill(7)),
      market: () => CA,
      robotsMode: () => 'ignore',
      now: clock.now,
      network: {
        open(context) {
          opened.push({
            context,
            savedRuns: tmp.db.orm.select().from(schema.searchRun).all().length,
          });
          const refuse = () =>
            Promise.reject(Object.assign(new Error('no network in tests'), { code: 'ENOTFOUND' }));
          return { lookup: refuse, exchange: refuse };
        },
      },
      scheduler: { timers, probe: async () => true },
      search: { timers, ...search },
      jobs: (context) => {
        jobContexts.push(Object.keys(context).sort());
        return [];
      },
      onError: () => {},
    });
    return runtime;
  }

  it('claims the door of the fetcher it made: the search reaches the Catalog through it, after saving', async () => {
    const rt = build();
    // The fetcher the runtime hands out is the session-drop wrapper: not a fetcher whose door can
    // be claimed, so no code holding it can reach the Catalog.
    expect(() => claimGlobalCatalogDoor(rt.fetcher)).toThrow(/not a fetcher createFetcher made/);
    const started = rt.search.start({ input: 'crew sock', origin: 'user' });
    if (!started.ok) throw new Error('not started');
    for (let i = 0; i < 60; i++) await advanceBy(clock, [timers], 1_000);
    await rt.search.settled(started.searchRunId);
    const catalog = opened.filter((o) => o.context.globalCatalogSearch !== undefined);
    expect(catalog).toHaveLength(1);
    expect(catalog[0]?.savedRuns).toBe(1);
    expect(catalog[0]?.context.globalCatalogSearch).toMatchObject({
      query: 'crew sock',
      country: 'CA',
      currency: 'CAD',
    });
  });

  it('hands the endpoint service to the search alone: a search asks its planner, and links the run', async () => {
    // The fake adapter reads the real clock for its deadline: the search's clock runs ahead of it.
    clock.ms = Date.now() + 24 * 60 * MIN;
    // Interpret and its repair, none of them an answer; no summary call (it is off, fix round 1).
    const fake = new FakeAdapter(['not an answer', 'no'].map((t) => ({ reply: fakeReply(t) })));
    const asked: string[] = [];
    const endpointFor: EndpointFor = (role) => {
      asked.push(role);
      return role !== 'planner'
        ? null
        : {
            adapter: fake,
            endpoint: {
              baseUrl: 'https://api.example.test/v1',
              model: 'fake-model',
              key: new EndpointKey('sk-composition-key-0001'),
              capabilities: UNKNOWN_CAPABILITIES,
            },
            role,
            prices: null,
            pricesIncomplete: true,
            breaker: { isOpen: () => false, recordSuccess: () => {}, recordFailure: () => {} },
          };
    };
    const rt = build({ endpointFor });
    const started = rt.search.start({ input: 'crew sock', origin: 'user' });
    if (!started.ok) throw new Error('not started');
    for (let i = 0; i < 60; i++) await advanceBy(clock, [timers], 1_000);
    await rt.search.settled(started.searchRunId);
    expect(asked).toEqual(['planner', 'judge']);
    expect(fake.calls).toHaveLength(2);
    const events = tmp.db.orm.select().from(schema.searchEvent).all();
    expect(events.filter((e) => JSON.stringify(e.payload).includes('"summary"'))).toEqual([]);
    const saved = tmp.db.orm.select().from(schema.searchRun).all()[0];
    const runs = tmp.db.orm.select().from(schema.run).all();
    expect(runs).toMatchObject([{ type: 'fast_search', status: 'completed' }]);
    expect(saved?.runId).toBe(runs[0]?.id);
  });

  it('gives the jobs the fetcher and nothing else: no issuer, no web search', () => {
    build();
    expect(jobContexts).toEqual([['fetcher']]);
  });

  it('registers the hourly web-search cache purge beside the other jobs', async () => {
    expect(JOB_NAMES).toContain(SEARCH_CACHE_PURGE_JOB_NAME);
    const rt = build();
    const old = new Date(clock.ms - 25 * 60 * MIN).toISOString();
    const fresh = new Date(clock.ms - 60 * MIN).toISOString();
    for (const [queryKey, fetchedAt] of [
      ['old query', old],
      ['fresh query', fresh],
    ] as const) {
      tmp.db.orm
        .insert(schema.searchQueryCache)
        .values({
          provider: 'searxng',
          queryKey,
          country: 'CA',
          language: 'en',
          results: [],
          engines: [],
          fetchedAt,
        })
        .run();
    }
    rt.start();
    await flush();
    expect(rt.jobs().find((j) => j.name === SEARCH_CACHE_PURGE_JOB_NAME)?.cron).toBe('17 * * * *');
    await advanceBy(clock, [timers], 2 * MIN);
    const left = tmp.db.orm.select().from(schema.searchQueryCache).all();
    expect(left.map((r) => r.queryKey)).toEqual(['fresh query']);
  });
});

describe('who holds a web search or a Catalog issuer (S§5.3)', () => {
  const SRC = join(import.meta.dirname, '../../src');
  const files = (dir: string): string[] =>
    readdirSync(join(SRC, dir), { withFileTypes: true }).flatMap((e) =>
      e.isDirectory() ? files(join(dir, e.name)) : [join(dir, e.name)],
    );

  it('nothing on the sweep, alert or job path names a web search or the ticket issuer', () => {
    const offPath = ['sweep', 'watches', 'notify', 'runs', 'scheduler', 'ops', 'directory'];
    const named = offPath
      .flatMap(files)
      .filter((f) =>
        /\bWebSearch\b|createWebSearch|CatalogTicketIssuer|CatalogSource\b|issuer/.test(
          readFileSync(join(SRC, f), 'utf8'),
        ),
      );
    expect(named).toEqual([]);
  });
});
