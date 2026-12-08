// The web-search interface (S§5.3): provider order and fall-through, the token buckets, the
// back-off, the 24-hour cache, the caller's purpose, the deadline and abort, and the engine report.
import { CoverageRecord, CoverageSource } from '@agentic-dasher/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  BUCKET_CAPACITY,
  createSearxngProvider,
  createTavilyProvider,
  createWebSearch,
  ENGINE_BACKOFF_MS,
  engineCoverage,
  memoryBucketStore,
  memoryQueryCache,
  memoryRediscoveryLedger,
  type ProviderAnswer,
  type ProviderRequest,
  REDISCOVERY_INTERVAL_MS,
  SEARCH_CACHE_TTL_MS,
  type SearchOptions,
  type SearchProvider,
  secretKey,
  sqliteBucketStore,
  sqliteQueryCache,
  type WebSearchDeps,
} from '../../src/index.ts';
import {
  FakeClock,
  type ScriptedServer,
  scriptedServer,
  searxngBody,
  T0,
  type TempDatabase,
  tempDatabase,
} from './helpers.ts';

const MARKET = { country: 'CA', language: 'en-CA' };

interface FakeProvider extends SearchProvider {
  readonly calls: ProviderRequest[];
}

function fake(
  id: string,
  engines: readonly string[],
  answer: (req: ProviderRequest) => ProviderAnswer | Promise<ProviderAnswer>,
): FakeProvider {
  const calls: ProviderRequest[] = [];
  return {
    id,
    engines,
    calls,
    async query(req) {
      calls.push(req);
      return answer(req);
    },
  };
}

const hit = (url: string, engine: string) => ({ url, title: `T ${url}`, snippet: 'S', engine });

/** Every asked engine answered, the first one returned `urls`. */
const answering =
  (...urls: string[]) =>
  (req: ProviderRequest): ProviderAnswer => ({
    ok: true,
    hits: urls.map((u) => hit(u, req.engines[0] ?? '')),
    engines: req.engines.map((engine, i) => ({
      engine,
      status: i === 0 && urls.length > 0 ? ('answered' as const) : ('empty' as const),
      hits: i === 0 ? urls.length : 0,
    })),
  });

let clock: FakeClock;
beforeEach(() => {
  clock = new FakeClock(T0);
});

function options(over: Partial<SearchOptions> = {}): SearchOptions {
  return {
    purpose: { kind: 'user_search' },
    deadline: clock.now() + 20_000,
    signal: new AbortController().signal,
    ...over,
  };
}

function deps(providers: SearchProvider[], over: Partial<WebSearchDeps> = {}): WebSearchDeps {
  return {
    providers,
    buckets: memoryBucketStore(),
    cache: memoryQueryCache(),
    rediscovery: memoryRediscoveryLedger(),
    now: clock.now,
    ...over,
  };
}

describe('provider order', () => {
  it('uses the first provider that answers and reports every engine it asked', async () => {
    const first = fake('searxng', ['duckduckgo', 'brave'], answering('https://a.example/p/1'));
    const second = fake('tavily', ['tavily'], answering('https://b.example/p'));
    const web = createWebSearch(deps([first, second]));
    const outcome = await web.search('  Raspberry  PI 5 ', MARKET, options());
    expect(outcome).toEqual({
      status: 'answered',
      reason: null,
      query: 'raspberry pi 5',
      market: MARKET,
      hits: [
        {
          url: 'https://a.example/p/1',
          title: 'T https://a.example/p/1',
          snippet: 'S',
          engine: 'searxng:duckduckgo',
          provider: 'searxng',
        },
      ],
      provider: 'searxng',
      fromCache: null,
      providers: [
        { provider: 'searxng', status: 'answered', reason: null },
        { provider: 'tavily', status: 'not_tried', reason: null },
      ],
      engines: [
        {
          engine: 'searxng:duckduckgo',
          provider: 'searxng',
          status: 'answered',
          reason: null,
          hits: 1,
          backoffUntil: null,
        },
        {
          engine: 'searxng:brave',
          provider: 'searxng',
          status: 'empty',
          reason: null,
          hits: 0,
          backoffUntil: null,
        },
      ],
    });
    expect(first.calls[0]?.query).toBe('raspberry pi 5');
    expect(first.calls[0]?.market).toEqual(MARKET);
    expect(second.calls).toHaveLength(0);
  });

  it('falls through when the request fails', async () => {
    const first = fake('searxng', ['duckduckgo', 'brave'], (req) => ({
      ok: false,
      reason: 'network_error',
      hits: [],
      engines: req.engines.map((engine) => ({
        engine,
        status: 'errored' as const,
        reason: 'network_error' as const,
        hits: 0,
      })),
    }));
    const second = fake('tavily', ['tavily'], answering('https://b.example/p'));
    const outcome = await createWebSearch(deps([first, second])).search('pi 5', MARKET, options());
    expect(outcome.status).toBe('answered');
    expect(outcome.provider).toBe('tavily');
    expect(outcome.hits.map((h) => [h.engine, h.provider])).toEqual([['tavily', 'tavily']]);
    expect(outcome.providers).toEqual([
      { provider: 'searxng', status: 'fell_through', reason: 'network_error' },
      { provider: 'tavily', status: 'answered', reason: null },
    ]);
    expect(outcome.engines.map((e) => [e.engine, e.status, e.reason])).toEqual([
      ['searxng:duckduckgo', 'errored', 'network_error'],
      ['searxng:brave', 'errored', 'network_error'],
      ['tavily', 'answered', null],
    ]);
  });

  it('falls through when nothing came back and an engine did not answer, and backs that engine off', async () => {
    const buckets = memoryBucketStore();
    const first = fake('searxng', ['duckduckgo', 'brave'], (req) => ({
      ok: true,
      hits: [],
      engines: req.engines.map((engine) =>
        engine === 'brave'
          ? { engine, status: 'throttled' as const, reason: 'too_many_requests' as const, hits: 0 }
          : { engine, status: 'empty' as const, hits: 0 },
      ),
    }));
    const second = fake('exa', ['exa'], answering('https://c.example/p'));
    const web = createWebSearch(deps([first, second], { buckets }));
    const outcome = await web.search('pi 5', MARKET, options());
    expect(outcome.provider).toBe('exa');
    expect(outcome.providers[0]).toEqual({
      provider: 'searxng',
      status: 'fell_through',
      reason: 'no_engine_answered',
    });
    expect(outcome.engines[1]).toEqual({
      engine: 'searxng:brave',
      provider: 'searxng',
      status: 'throttled',
      reason: 'too_many_requests',
      hits: 0,
      backoffUntil: '2026-12-07T09:10:00.000Z',
    });
    expect(buckets.read('searxng:brave')?.backoffUntil).toBe(T0 + ENGINE_BACKOFF_MS);

    // Within the 600 s the engine is not asked and spends no token; then it is asked again.
    clock.advance(ENGINE_BACKOFF_MS - 1);
    const during = await web.search('another query', MARKET, options());
    expect(first.calls[1]?.engines).toEqual(['duckduckgo']);
    expect(during.engines.find((e) => e.engine === 'searxng:brave')).toMatchObject({
      status: 'skipped_backoff',
      backoffUntil: '2026-12-07T09:10:00.000Z',
    });
    // The query taken at T0 came back with the refill; the skipped search took none.
    expect(buckets.read('searxng:brave')?.tokens).toBe(BUCKET_CAPACITY);
    clock.advance(1);
    await web.search('a third query', MARKET, options());
    expect(first.calls[2]?.engines).toEqual(['duckduckgo', 'brave']);
  });

  it('backs off for a longer Retry-After, at most an hour', async () => {
    const buckets = memoryBucketStore();
    const throttled = (retryAfterMs: number) =>
      fake('tavily', ['tavily'], () => ({
        ok: false,
        reason: 'throttled',
        hits: [],
        engines: [
          {
            engine: 'tavily',
            status: 'throttled',
            reason: 'too_many_requests',
            hits: 0,
            retryAfterMs,
          },
        ],
      }));
    await createWebSearch(deps([throttled(900_000)], { buckets })).search('q', MARKET, options());
    expect(buckets.read('tavily')?.backoffUntil).toBe(T0 + 900_000);
    const other = memoryBucketStore();
    await createWebSearch(deps([throttled(86_400_000)], { buckets: other })).search(
      'q',
      MARKET,
      options(),
    );
    expect(other.read('tavily')?.backoffUntil).toBe(T0 + 3_600_000);
  });

  it('takes an answer where every asked engine found nothing as the answer: no fall-through, no cache', async () => {
    const cache = memoryQueryCache();
    const first = fake('searxng', ['duckduckgo', 'brave'], answering());
    const second = fake('tavily', ['tavily'], answering('https://b.example/p'));
    const web = createWebSearch(deps([first, second], { cache }));
    const outcome = await web.search('pi 5', MARKET, options());
    expect(outcome.status).toBe('empty');
    expect(outcome.provider).toBe('searxng');
    expect(outcome.providers[0]).toEqual({ provider: 'searxng', status: 'empty', reason: null });
    expect(second.calls).toHaveLength(0);
    expect(cache.get({ provider: 'searxng', queryKey: 'pi 5', ...MARKET }, clock.now())).toBeNull();
  });

  it('skips a provider whose engines have no token left, without asking it', async () => {
    const buckets = memoryBucketStore();
    const first = fake('searxng', ['duckduckgo'], answering('https://a.example/p'));
    const second = fake('tavily', ['tavily'], answering('https://b.example/p'));
    const web = createWebSearch(deps([first, second], { buckets }));
    for (let i = 0; i < BUCKET_CAPACITY; i++) await web.search(`query ${i}`, MARKET, options());
    expect(first.calls).toHaveLength(BUCKET_CAPACITY);
    const outcome = await web.search('one more', MARKET, options());
    expect(first.calls).toHaveLength(BUCKET_CAPACITY);
    expect(outcome.provider).toBe('tavily');
    expect(outcome.providers[0]).toEqual({
      provider: 'searxng',
      status: 'skipped',
      reason: 'no_engine_available',
    });
    expect(outcome.engines[0]).toMatchObject({
      engine: 'searxng:duckduckgo',
      status: 'skipped_no_tokens',
    });
  });

  it('does not overdraw a bucket under concurrent searches', async () => {
    const first = fake('searxng', ['duckduckgo'], answering('https://a.example/p'));
    const web = createWebSearch(deps([first]));
    const outcomes = await Promise.all(
      Array.from({ length: 30 }, (_, i) => web.search(`query ${i}`, MARKET, options())),
    );
    expect(first.calls).toHaveLength(BUCKET_CAPACITY);
    expect(outcomes.filter((o) => o.status === 'answered')).toHaveLength(BUCKET_CAPACITY);
    expect(outcomes.filter((o) => o.status === 'no_answer')).toHaveLength(10);
  });

  it('reports no answer when no provider answered, and a provider that throws is one that failed', async () => {
    const broken = fake('searxng', ['duckduckgo'], () => {
      throw new Error('a bug with tvly-SECRET in it');
    });
    const outcome = await createWebSearch(deps([broken])).search('pi 5', MARKET, options());
    expect(outcome.status).toBe('no_answer');
    expect(outcome.hits).toEqual([]);
    expect(outcome.providers).toEqual([
      { provider: 'searxng', status: 'fell_through', reason: 'internal' },
    ]);
    expect(outcome.engines[0]).toMatchObject({ status: 'errored', reason: 'internal' });
    expect(JSON.stringify(outcome)).not.toContain('SECRET');
  });

  it('never throws when a store does', async () => {
    const first = fake('searxng', ['duckduckgo'], answering('https://a.example/p'));
    const outcome = await createWebSearch(
      deps([first], {
        buckets: {
          read: () => null,
          update: () => {
            throw new Error('database is locked');
          },
        },
      }),
    ).search('pi 5', MARKET, options());
    expect(outcome.status).toBe('no_answer');
    expect(first.calls).toHaveLength(0);
    expect(outcome.engines[0]).toMatchObject({ status: 'errored', reason: 'internal' });
  });
});

describe('hits', () => {
  it('keeps http(s) links once each, with bounded plain text, and never more than 50', async () => {
    const first = fake('searxng', ['duckduckgo'], () => ({
      ok: true,
      hits: [
        hit('javascript:alert(1)', 'duckduckgo'),
        hit('/relative', 'duckduckgo'),
        {
          url: 'https://a.example/p',
          title: ` A\u0000 ${'x'.repeat(400)}`,
          snippet: 'Was $10\nNow $5',
          engine: 'duckduckgo',
        },
        hit('https://a.example/p', 'duckduckgo'),
        ...Array.from({ length: 60 }, (_, i) => hit(`https://s${i}.example/p`, 'duckduckgo')),
      ],
      engines: [{ engine: 'duckduckgo', status: 'answered', hits: 63 }],
    }));
    const outcome = await createWebSearch(deps([first])).search('pi 5', MARKET, options());
    expect(outcome.hits).toHaveLength(50);
    const top = outcome.hits[0];
    expect(top?.url).toBe('https://a.example/p');
    expect(top?.title.startsWith('A x')).toBe(true);
    expect([...(top?.title ?? '')]).toHaveLength(300);
    // The snippet is carried as text only: what it says is not read.
    expect(top?.snippet).toBe('Was $10 Now $5');
  });
});

describe('the 24-hour cache', () => {
  it('answers a repeated query from the cache: no token, no request, and when it was fetched', async () => {
    const buckets = memoryBucketStore();
    const first = fake('searxng', ['duckduckgo', 'brave'], answering('https://a.example/p'));
    const web = createWebSearch(deps([first], { buckets }));
    await web.search('Pi 5', MARKET, options());
    clock.advance(3_600_000);
    const outcome = await web.search(' pi   5', MARKET, options());
    expect(first.calls).toHaveLength(1);
    expect(buckets.read('searxng:duckduckgo')?.tokens).toBe(BUCKET_CAPACITY - 1);
    expect(outcome.status).toBe('answered');
    expect(outcome.fromCache).toEqual({ fetchedAt: '2026-12-07T09:00:00.000Z' });
    expect(outcome.providers).toEqual([{ provider: 'searxng', status: 'cached', reason: null }]);
    expect(outcome.engines).toEqual([
      {
        engine: 'searxng:duckduckgo',
        provider: 'searxng',
        status: 'cached',
        reason: null,
        hits: 1,
        backoffUntil: null,
      },
    ]);
    expect(outcome.hits.map((h) => h.engine)).toEqual(['searxng:duckduckgo']);

    // Another market is another entry.
    await web.search('pi 5', { country: 'US', language: 'en-US' }, options());
    expect(first.calls).toHaveLength(2);

    // From the 24th hour on the entry is not used.
    clock.advance(SEARCH_CACHE_TTL_MS - 3_600_000);
    const fresh = await web.search('pi 5', MARKET, options());
    expect(fresh.fromCache).toBeNull();
    expect(first.calls).toHaveLength(3);
  });

  it('uses a later provider’s cached answer when an earlier one fails, before spending its token', async () => {
    const cache = memoryQueryCache();
    const buckets = memoryBucketStore();
    cache.put(
      { provider: 'tavily', queryKey: 'pi 5', ...MARKET },
      { hits: [hit('https://t.example/p', 'tavily')], engines: ['tavily'], fetchedAt: T0 - 60_000 },
    );
    const first = fake('searxng', ['duckduckgo'], (req) => ({
      ok: false,
      reason: 'timed_out',
      hits: [],
      engines: req.engines.map((engine) => ({
        engine,
        status: 'timed_out' as const,
        reason: 'deadline' as const,
        hits: 0,
      })),
    }));
    const second = fake('tavily', ['tavily'], answering('https://other.example/p'));
    const outcome = await createWebSearch(deps([first, second], { cache, buckets })).search(
      'pi 5',
      MARKET,
      options(),
    );
    expect(second.calls).toHaveLength(0);
    expect(buckets.read('tavily')).toBeNull();
    expect(outcome.provider).toBe('tavily');
    expect(outcome.fromCache).toEqual({ fetchedAt: '2026-12-07T08:59:00.000Z' });
  });

  it('does not cache a failed answer', async () => {
    const cache = memoryQueryCache();
    const first = fake('searxng', ['duckduckgo'], () => ({
      ok: false,
      reason: 'http_error',
      httpStatus: 500,
      hits: [],
      engines: [{ engine: 'duckduckgo', status: 'errored', reason: 'http_error', hits: 0 }],
    }));
    await createWebSearch(deps([first], { cache })).search('pi 5', MARKET, options());
    expect(cache.get({ provider: 'searxng', queryKey: 'pi 5', ...MARKET }, clock.now())).toBeNull();
  });
});

describe('the caller’s purpose', () => {
  it('refuses a caller that states no purpose it may have (a watch sweep has none)', async () => {
    const first = fake('searxng', ['duckduckgo'], answering('https://a.example/p'));
    const web = createWebSearch(deps([first]));
    for (const purpose of [{ kind: 'sweep' }, {}, null, { kind: 'rediscovery', watchId: 0 }]) {
      const outcome = await web.search(
        'pi 5',
        MARKET,
        options({ purpose: purpose as unknown as SearchOptions['purpose'] }),
      );
      expect(outcome).toMatchObject({ status: 'refused', reason: 'purpose', hits: [] });
    }
    expect(first.calls).toHaveLength(0);
  });

  it('runs a watch’s re-discovery at most once a day', async () => {
    const first = fake('searxng', ['duckduckgo'], answering('https://a.example/p'));
    const web = createWebSearch(deps([first]));
    const rediscover = (watchId: number) =>
      web.search(
        `watch ${watchId}`,
        MARKET,
        options({ purpose: { kind: 'rediscovery', watchId } }),
      );
    expect((await rediscover(7)).status).toBe('answered');
    clock.advance(REDISCOVERY_INTERVAL_MS - 1);
    expect(await rediscover(7)).toMatchObject({ status: 'refused', reason: 'rediscovery_daily' });
    expect((await rediscover(8)).status).toBe('answered');
    clock.advance(1);
    expect((await rediscover(7)).status).toBe('answered');
    expect(REDISCOVERY_INTERVAL_MS).toBe(86_400_000);
  });
});

describe('input', () => {
  it('refuses a query or market it cannot key', async () => {
    const first = fake('searxng', ['duckduckgo'], answering('https://a.example/p'));
    const web = createWebSearch(deps([first]));
    expect(await web.search('   ', MARKET, options())).toMatchObject({
      status: 'invalid',
      reason: 'query',
    });
    expect(await web.search('pi', { country: 'Canada', language: 'en' }, options())).toMatchObject({
      status: 'invalid',
      reason: 'market',
    });
    expect(first.calls).toHaveLength(0);
  });
});

describe('deadline and abort', () => {
  it('asks nobody once the deadline has passed or the caller aborted', async () => {
    const first = fake('searxng', ['duckduckgo'], answering('https://a.example/p'));
    const web = createWebSearch(deps([first]));
    expect(await web.search('pi 5', MARKET, options({ deadline: clock.now() }))).toMatchObject({
      status: 'timed_out',
    });
    const aborted = new AbortController();
    aborted.abort();
    expect(await web.search('pi 5', MARKET, options({ signal: aborted.signal }))).toMatchObject({
      status: 'cancelled',
    });
    expect(first.calls).toHaveLength(0);
  });

  it('passes the deadline and signal to the provider and stops after a cancel mid-flight', async () => {
    const controller = new AbortController();
    const first = fake('searxng', ['duckduckgo'], async (req) => {
      controller.abort();
      expect(req.signal.aborted).toBe(true);
      expect(req.deadline).toBe(T0 + 20_000);
      return {
        ok: false,
        reason: 'cancelled',
        hits: [],
        engines: [{ engine: 'duckduckgo', status: 'timed_out', reason: 'cancelled', hits: 0 }],
      };
    });
    const second = fake('tavily', ['tavily'], answering('https://b.example/p'));
    const outcome = await createWebSearch(deps([first, second])).search(
      'pi 5',
      MARKET,
      options({ signal: controller.signal }),
    );
    expect(outcome.status).toBe('cancelled');
    expect(second.calls).toHaveLength(0);
    expect(outcome.providers).toEqual([
      { provider: 'searxng', status: 'fell_through', reason: 'cancelled' },
      { provider: 'tavily', status: 'not_tried', reason: null },
    ]);
  });

  it('stops at the deadline while a provider is slow, and tries no further provider', async () => {
    const first = fake('searxng', ['duckduckgo'], (req) => {
      clock.set(req.deadline);
      return {
        ok: false,
        reason: 'timed_out',
        hits: [],
        engines: [{ engine: 'duckduckgo', status: 'timed_out', reason: 'deadline', hits: 0 }],
      };
    });
    const second = fake('tavily', ['tavily'], answering('https://b.example/p'));
    const outcome = await createWebSearch(deps([first, second])).search('pi 5', MARKET, options());
    expect(outcome.status).toBe('timed_out');
    expect(second.calls).toHaveLength(0);
  });
});

describe('the coverage record', () => {
  it('gives each engine its S§2.8 entry', async () => {
    const first = fake('searxng', ['duckduckgo', 'brave', 'mojeek', 'qwant'], (req) => ({
      ok: true,
      hits: [hit('https://a.example/p', 'duckduckgo')],
      engines: [
        { engine: 'duckduckgo', status: 'answered', hits: 1 },
        { engine: 'brave', status: 'throttled', reason: 'captcha', hits: 0 },
        { engine: 'mojeek', status: 'timed_out', reason: 'engine_timeout', hits: 0 },
        { engine: 'qwant', status: 'errored', reason: 'engine_error', hits: 0 },
      ].filter((e) => req.engines.includes(e.engine)) as ProviderAnswer['engines'],
    }));
    const buckets = memoryBucketStore();
    const web = createWebSearch(deps([first], { buckets }));
    const outcome = await web.search('pi 5', MARKET, options());
    const sources = outcome.engines.map(engineCoverage);
    expect(sources).toEqual([
      expect.objectContaining({
        kind: 'web_search',
        engine: 'searxng-duckduckgo',
        attempted: true,
        completed: true,
        walled: false,
        timedOut: false,
      }),
      expect.objectContaining({
        engine: 'searxng-brave',
        attempted: true,
        completed: false,
        walled: true,
        timedOut: false,
      }),
      expect.objectContaining({
        engine: 'searxng-mojeek',
        attempted: true,
        completed: false,
        timedOut: true,
      }),
      expect.objectContaining({
        engine: 'searxng-qwant',
        attempted: true,
        completed: false,
        walled: false,
        timedOut: false,
      }),
    ]);
    for (const s of sources) expect(CoverageSource.safeParse(s).success).toBe(true);
    expect(CoverageRecord.safeParse({ sources }).success).toBe(true);

    // A skipped engine was enabled and not attempted.
    const later = await web.search('pi 6', MARKET, options());
    const brave = later.engines.find((e) => e.engine === 'searxng:brave');
    expect(brave?.status).toBe('skipped_backoff');
    expect(engineCoverage(brave as NonNullable<typeof brave>)).toMatchObject({
      enabled: true,
      attempted: false,
      completed: false,
    });
  });
});

describe('end to end on SearXNG and SQLite', () => {
  let server: ScriptedServer;
  let temp: TempDatabase;
  beforeEach(async () => {
    server = await scriptedServer(() => ({
      body: searxngBody(
        [{ url: 'https://pishop.ca/p/pi5', engine: 'duckduckgo' }],
        [['brave', 'too many requests']],
      ),
    }));
    temp = tempDatabase();
  });
  afterEach(async () => {
    await server.close();
    temp.dispose();
  });

  it('answers, backs Brave off in the table and caches the answer across a restart', async () => {
    const db = temp.open();
    const web = createWebSearch({
      providers: [createSearxngProvider({ id: 'searxng', baseUrl: server.origin })],
      buckets: sqliteBucketStore(db),
      cache: sqliteQueryCache(db),
      rediscovery: memoryRediscoveryLedger(),
      now: clock.now,
    });
    const outcome = await web.search('Raspberry Pi 5', MARKET, options());
    expect(outcome.status).toBe('answered');
    expect(outcome.engines.map((e) => [e.engine, e.status])).toEqual([
      ['searxng:duckduckgo', 'answered'],
      ['searxng:brave', 'throttled'],
    ]);
    expect(server.seen[0]?.url.searchParams.get('engines')).toBe('duckduckgo,brave');

    const reopened = temp.open();
    const again = createWebSearch({
      providers: [createSearxngProvider({ id: 'searxng', baseUrl: server.origin })],
      buckets: sqliteBucketStore(reopened),
      cache: sqliteQueryCache(reopened),
      rediscovery: memoryRediscoveryLedger(),
      now: clock.now,
    });
    const cached = await again.search('raspberry pi 5', MARKET, options());
    expect(cached.fromCache).toEqual({ fetchedAt: '2026-12-07T09:00:00.000Z' });
    expect(server.seen).toHaveLength(1);
    const other = await again.search('raspberry pi 4', MARKET, options());
    expect(other.engines.find((e) => e.engine === 'searxng:brave')?.status).toBe('skipped_backoff');
    expect(server.seen[1]?.url.searchParams.get('engines')).toBe('duckduckgo');
  });

  it('keeps a Tavily key out of the whole outcome when Tavily fails', async () => {
    server.script((req) => ({
      status: 401,
      body: { detail: { error: String(req.headers.authorization) } },
    }));
    const key = secretKey('tvly-SECRET-xyz');
    if (key === null) throw new Error('key');
    const web = createWebSearch(
      deps([createTavilyProvider({ key, endpoint: `${server.origin}/search` })]),
    );
    const outcome = await web.search('pi 5', MARKET, options());
    expect(outcome.status).toBe('no_answer');
    expect(outcome.engines[0]).toMatchObject({
      engine: 'tavily',
      status: 'errored',
      reason: 'unauthorized',
    });
    expect(JSON.stringify(outcome)).not.toContain('SECRET');
  });
});
