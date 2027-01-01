// The web-search interface (S§5.3): provider order and fall-through, the token buckets, the
// back-off, the 24-hour cache, the caller's purpose, the deadline and abort, and the engine report.
import { getEventListeners } from 'node:events';
import { CoverageRecord, CoverageSource } from '@agentic-dasher/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  BUCKET_CAPACITY,
  backOffEngine,
  createExaProvider,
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
import { type CacheKey, cacheQueryKey } from '../../src/search/cache.ts';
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

/** The cache entry of `query` for a provider configured with `engines`. */
const entry = (provider: string, engines: readonly string[], query: string): CacheKey => ({
  provider,
  queryKey: cacheQueryKey(query, provider, engines),
  ...MARKET,
});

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
    // A Retry-After that is not a number is no reason to skip the 600 s.
    const third = memoryBucketStore();
    await createWebSearch(deps([throttled(Number.NaN)], { buckets: third })).search(
      'q',
      MARKET,
      options(),
    );
    expect(third.read('tavily')?.backoffUntil).toBe(T0 + ENGINE_BACKOFF_MS);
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
    expect(cache.get(entry('searxng', ['duckduckgo', 'brave'], 'pi 5'), clock.now())).toBeNull();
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

  it('turns bidi controls and control characters in a title into one plain line', async () => {
    const first = fake('searxng', ['duckduckgo'], () => ({
      ok: true,
      hits: [
        {
          url: 'https://a.example/p',
          title: 'a‮b⁦c\nd\u0000e f',
          snippet: '',
          engine: 'duckduckgo',
        },
      ],
      engines: [{ engine: 'duckduckgo', status: 'answered', hits: 1 }],
    }));
    const outcome = await createWebSearch(deps([first])).search('pi 5', MARKET, options());
    expect(outcome.hits[0]?.title).toBe('a b c d e f');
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
    cache.put(entry('tavily', ['tavily'], 'pi 5'), {
      hits: [hit('https://t.example/p', 'tavily')],
      engines: ['tavily'],
      fetchedAt: T0 - 60_000,
    });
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
    expect(cache.get(entry('searxng', ['duckduckgo'], 'pi 5'), clock.now())).toBeNull();
  });
});

describe('the cache and the engines a provider is configured with', () => {
  const OLD = ['duckduckgo', 'brave'];
  const NEW = ['duckduckgo', 'yahoo', 'bing'];

  it('keeps an answer for the engine list it was asked under: another list asks again', async () => {
    const cache = memoryQueryCache();
    const before = fake('searxng', OLD, answering('https://old.example/p'));
    const after = fake('searxng', NEW, answering('https://new.example/p'));
    await createWebSearch(deps([before], { cache })).search('pi 5', MARKET, options());
    const changed = createWebSearch(deps([after], { cache }));
    const outcome = await changed.search('pi 5', MARKET, options());
    expect(outcome.fromCache).toBeNull();
    expect(outcome.hits.map((h) => h.url)).toEqual(['https://new.example/p']);
    // Two entries: each list still finds its own.
    expect((await changed.search('pi 5', MARKET, options())).fromCache).not.toBeNull();
    const back = await createWebSearch(deps([before], { cache })).search('pi 5', MARKET, options());
    expect(back.hits.map((h) => h.url)).toEqual(['https://old.example/p']);
    expect([before.calls.length, after.calls.length]).toEqual([1, 1]);
  });

  it('writes a partly asked answer to the same entry, which answers when every engine is free again', async () => {
    const buckets = memoryBucketStore();
    backOffEngine(buckets, 'searxng:yahoo', T0 + 600_000, T0);
    const first = fake('searxng', NEW, answering('https://a.example/p'));
    const web = createWebSearch(deps([first], { buckets }));
    await web.search('pi 5', MARKET, options());
    expect(first.calls[0]?.engines).toEqual(['duckduckgo', 'bing']);
    clock.advance(600_000);
    const outcome = await web.search('pi 5', MARKET, options());
    expect(outcome.fromCache).toEqual({ fetchedAt: '2026-12-07T09:00:00.000Z' });
    expect(first.calls).toHaveLength(1);
  });

  it('reads the entry of a fully asked answer while an engine is backing off', async () => {
    const buckets = memoryBucketStore();
    const first = fake('searxng', NEW, answering('https://a.example/p'));
    const web = createWebSearch(deps([first], { buckets }));
    await web.search('pi 5', MARKET, options());
    backOffEngine(buckets, 'searxng:yahoo', T0 + 600_000, T0);
    expect((await web.search('pi 5', MARKET, options())).fromCache).not.toBeNull();
    expect(first.calls).toHaveLength(1);
  });

  it('keys Tavily and Exa by the query alone, as before: each is one engine', async () => {
    const cache = memoryQueryCache();
    for (const id of ['tavily', 'exa']) {
      await createWebSearch(
        deps([fake(id, [id], answering(`https://${id}.example/p`))], { cache }),
      ).search('pi 5', MARKET, options());
      expect(
        cache.get({ provider: id, queryKey: 'pi 5', ...MARKET }, clock.now())?.engines,
        id,
      ).toEqual([id]);
    }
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
    const rediscover = (watchId: number, runId: string) =>
      web.search(
        `watch ${watchId} ${runId}`,
        MARKET,
        options({ purpose: { kind: 'rediscovery', watchId, runId } }),
      );
    expect((await rediscover(7, 'day-1')).status).toBe('answered');
    clock.advance(REDISCOVERY_INTERVAL_MS - 1);
    expect(await rediscover(7, 'day-2')).toMatchObject({
      status: 'refused',
      reason: 'rediscovery_daily',
    });
    expect((await rediscover(8, 'day-2')).status).toBe('answered');
    clock.advance(1);
    expect((await rediscover(7, 'day-2')).status).toBe('answered');
    expect(REDISCOVERY_INTERVAL_MS).toBe(86_400_000);
  });

  it('refuses a re-discovery purpose without a usable run id', async () => {
    const first = fake('searxng', ['duckduckgo'], answering('https://a.example/p'));
    const web = createWebSearch(deps([first]));
    for (const runId of [undefined, '', 7, 'x'.repeat(65), 'a b']) {
      const purpose = { kind: 'rediscovery', watchId: 7, runId } as unknown;
      expect(
        await web.search('pi 5', MARKET, options({ purpose: purpose as SearchOptions['purpose'] })),
      ).toMatchObject({ status: 'refused', reason: 'purpose' });
    }
    expect(first.calls).toHaveLength(0);
  });
});

describe('a re-discovery run (S§5.3: it runs at most daily; S§5.6 step 2 makes two searches)', () => {
  const run = (watchId: number, runId: string) =>
    options({ purpose: { kind: 'rediscovery', watchId, runId } });
  const failing = (req: ProviderRequest): ProviderAnswer => ({
    ok: false,
    reason: 'network_error',
    hits: [],
    engines: req.engines.map((engine) => ({
      engine,
      status: 'errored' as const,
      reason: 'network_error' as const,
      hits: 0,
    })),
  });

  it('admits both searches of one run in parallel (name; name + country)', async () => {
    const first = fake('searxng', ['duckduckgo'], answering('https://a.example/p'));
    const web = createWebSearch(deps([first]));
    const [a, b] = await Promise.all([
      web.search('sony wh-1000xm5', MARKET, run(3, 'r1')),
      web.search('sony wh-1000xm5 canada', MARKET, run(3, 'r1')),
    ]);
    expect([a.status, b.status]).toEqual(['answered', 'answered']);
    expect(first.calls).toHaveLength(2);
    // The run was used: another run of the watch waits its day.
    expect(await web.search('sony', MARKET, run(3, 'r2'))).toMatchObject({
      status: 'refused',
      reason: 'rediscovery_daily',
    });
  });

  it('admits at most 4 searches of one run', async () => {
    const first = fake('searxng', ['duckduckgo'], answering('https://a.example/p'));
    const web = createWebSearch(deps([first]));
    const outcomes = [];
    for (let i = 0; i < 5; i++) outcomes.push(await web.search(`q ${i}`, MARKET, run(3, 'r1')));
    expect(outcomes.map((o) => o.status)).toEqual([
      'answered',
      'answered',
      'answered',
      'answered',
      'refused',
    ]);
    expect(outcomes[4]?.reason).toBe('rediscovery_run_cap');
    expect(first.calls).toHaveLength(4);
  });

  it('does not use up the day when every provider failed: the watch is released', async () => {
    const broken = fake('searxng', ['duckduckgo'], failing);
    const web = createWebSearch(deps([broken]));
    const [a, b] = await Promise.all([
      web.search('tv', MARKET, run(7, 'r1')),
      web.search('tv canada', MARKET, run(7, 'r1')),
    ]);
    expect([a.status, b.status]).toEqual(['no_answer', 'no_answer']);
    clock.advance(60_000);
    expect((await web.search('tv', MARKET, run(7, 'r2'))).status).toBe('no_answer');
  });

  it('counts a run as used when one of its searches answered, even if the other failed', async () => {
    let calls = 0;
    const flaky = fake('searxng', ['duckduckgo'], (req) =>
      calls++ === 0 ? failing(req) : answering('https://a.example/p')(req),
    );
    const web = createWebSearch(deps([flaky]));
    expect((await web.search('tv', MARKET, run(7, 'r1'))).status).toBe('no_answer');
    // The watch was released after the failed search: the same run takes it again.
    expect((await web.search('tv canada', MARKET, run(7, 'r1'))).status).toBe('answered');
    expect(await web.search('tv', MARKET, run(7, 'r2'))).toMatchObject({
      status: 'refused',
      reason: 'rediscovery_daily',
    });
  });

  it('counts an empty answer and a cached answer as used', async () => {
    const cache = memoryQueryCache();
    const empty = fake('searxng', ['duckduckgo'], answering());
    const web = createWebSearch(deps([empty], { cache }));
    expect((await web.search('tv', MARKET, run(1, 'r1'))).status).toBe('empty');
    expect((await web.search('tv', MARKET, run(1, 'r2'))).reason).toBe('rediscovery_daily');

    cache.put(entry('searxng', ['duckduckgo'], 'radio'), {
      hits: [hit('https://a.example/p', 'duckduckgo')],
      engines: ['duckduckgo'],
      fetchedAt: T0,
    });
    expect((await web.search('radio', MARKET, run(2, 'r1'))).fromCache).not.toBeNull();
    expect((await web.search('radio', MARKET, run(2, 'r2'))).reason).toBe('rediscovery_daily');
  });

  it('admits exactly one of two runs racing for one watch', async () => {
    const first = fake('searxng', ['duckduckgo'], async (req) => {
      await new Promise((resolve) => setTimeout(resolve, 10));
      return answering('https://a.example/p')(req);
    });
    const web = createWebSearch(deps([first]));
    const outcomes = await Promise.all([
      web.search('tv', MARKET, run(9, 'a')),
      web.search('tv', MARKET, run(9, 'b')),
      web.search('tv uk', MARKET, run(9, 'b')),
    ]);
    expect(outcomes.map((o) => [o.status, o.reason])).toEqual([
      ['answered', null],
      ['refused', 'rediscovery_daily'],
      ['refused', 'rediscovery_daily'],
    ]);
    expect(first.calls).toHaveLength(1);
  });

  it('holds a watch while a failing run is in flight, and releases it when its last search ends', async () => {
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const slow = fake('searxng', ['duckduckgo'], async (req) => {
      await gate;
      return failing(req);
    });
    const web = createWebSearch(deps([slow]));
    const pending = web.search('tv', MARKET, run(4, 'a'));
    expect((await web.search('tv', MARKET, run(4, 'b'))).reason).toBe('rediscovery_daily');
    release();
    expect((await pending).status).toBe('no_answer');
    expect((await web.search('tv', MARKET, run(4, 'b'))).status).toBe('no_answer');
  });

  it('waits 24 hours from the start of a used run, to the millisecond', async () => {
    const first = fake('searxng', ['duckduckgo'], (req) => {
      // The run takes 20 s: the day counts from its start, so a daily job keeps its slot.
      clock.advance(20_000);
      return answering('https://a.example/p')(req);
    });
    const web = createWebSearch(deps([first]));
    expect((await web.search('tv', MARKET, run(5, 'd1'))).status).toBe('answered');
    clock.set(T0 + REDISCOVERY_INTERVAL_MS - 1);
    expect((await web.search('tv', MARKET, run(5, 'd2'))).reason).toBe('rediscovery_daily');
    clock.set(T0 + REDISCOVERY_INTERVAL_MS);
    expect((await web.search('tv', MARKET, run(5, 'd2'))).status).toBe('answered');
    // A clock that went back keeps the watch waiting.
    clock.set(T0);
    expect((await web.search('tv', MARKET, run(5, 'd3'))).reason).toBe('rediscovery_daily');
  });

  it('sends at most 4 requests for one run whose searches all time out (R1)', async () => {
    let sent = 0;
    const slow = fake('tavily', ['tavily'], () => {
      sent++;
      return new Promise<ProviderAnswer>(() => undefined);
    });
    // The clock is the test's and moves only once a search is over, so none is late before it is
    // sent, however slow the machine. The cut itself is a real timer of 5 ms, which nothing races.
    const web = createWebSearch(deps([slow]));
    const outcomes = [];
    for (let i = 0; i < 12; i++) {
      const deadline = clock.now() + 5;
      outcomes.push(await web.search('widget', MARKET, { ...run(1, 'same'), deadline }));
      clock.set(deadline);
    }
    expect(sent).toBe(4);
    expect(outcomes.map((o) => o.reason ?? o.status)).toEqual([
      ...Array(4).fill('timed_out'),
      ...Array(8).fill('rediscovery_run_cap'),
    ]);
  });

  it('touches the ledger only for a search that is sent', async () => {
    const first = fake('searxng', ['duckduckgo'], answering('https://a.example/p'));
    const web = createWebSearch(deps([first]));
    expect((await web.search('   ', MARKET, run(6, 'a'))).status).toBe('invalid');
    expect((await web.search('tv', MARKET, { ...run(6, 'a'), deadline: clock.now() })).status).toBe(
      'timed_out',
    );
    expect((await web.search('tv', MARKET, run(6, 'b'))).status).toBe('answered');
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

describe('a provider that ignores the deadline and the signal', () => {
  // Real time here: the provider never answers, so only the race against the deadline ends it.
  const hangs = (onCall?: () => void): FakeProvider =>
    fake('searxng', ['duckduckgo', 'brave'], () => {
      onCall?.();
      return new Promise<ProviderAnswer>(() => undefined);
    });
  const activeTimers = () => process.getActiveResourcesInfo().filter((r) => r === 'Timeout').length;

  it('is cut at the deadline: its engines timed out, nothing cached, the next provider not tried', async () => {
    const cache = memoryQueryCache();
    const second = fake('tavily', ['tavily'], answering('https://b.example/p'));
    const web = createWebSearch(deps([hangs(), second], { cache, now: Date.now }));
    const signal = new AbortController().signal;
    const timersBefore = activeTimers();
    const started = Date.now();
    const outcome = await web.search('pi 5', MARKET, {
      purpose: { kind: 'user_search' },
      deadline: Date.now() + 100,
      signal,
    });
    expect(Date.now() - started).toBeLessThan(1_000);
    expect(outcome.status).toBe('timed_out');
    expect(outcome.providers).toEqual([
      { provider: 'searxng', status: 'fell_through', reason: 'timed_out' },
      { provider: 'tavily', status: 'not_tried', reason: null },
    ]);
    expect(outcome.engines.map((e) => [e.engine, e.status, e.reason])).toEqual([
      ['searxng:duckduckgo', 'timed_out', 'deadline'],
      ['searxng:brave', 'timed_out', 'deadline'],
    ]);
    expect(second.calls).toHaveLength(0);
    // No timer and no abort listener is left behind.
    expect(activeTimers()).toBeLessThanOrEqual(timersBefore);
    expect(getEventListeners(signal, 'abort')).toHaveLength(0);
  });

  it('is cut by a cancel, and its late answer is ignored and not cached', async () => {
    const cache = memoryQueryCache();
    let answer: (a: ProviderAnswer) => void = () => undefined;
    const late = fake('searxng', ['duckduckgo'], () => {
      return new Promise<ProviderAnswer>((resolve) => {
        answer = resolve;
      });
    });
    const web = createWebSearch(deps([late], { cache, now: Date.now }));
    const controller = new AbortController();
    const pending = web.search('pi 5', MARKET, {
      purpose: { kind: 'user_search' },
      deadline: Date.now() + 60_000,
      signal: controller.signal,
    });
    setTimeout(() => controller.abort(), 20);
    const outcome = await pending;
    expect(outcome.status).toBe('cancelled');
    expect(outcome.engines.map((e) => [e.status, e.reason])).toEqual([['timed_out', 'cancelled']]);
    expect(outcome.providers[0]).toEqual({
      provider: 'searxng',
      status: 'fell_through',
      reason: 'cancelled',
    });
    const asked = late.calls[0];
    if (asked === undefined) throw new Error('not asked');
    answer(answering('https://a.example/p')(asked));
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(cache.get(entry('searxng', ['duckduckgo'], 'pi 5'), Date.now())).toBeNull();
    expect(getEventListeners(controller.signal, 'abort')).toHaveLength(0);
  });

  it('keeps no timer when it answers in time, even under a deadline weeks away', async () => {
    const slowish = fake('searxng', ['duckduckgo'], async (req) => {
      await new Promise((resolve) => setTimeout(resolve, 30));
      return answering('https://a.example/p')(req);
    });
    const web = createWebSearch(deps([slowish], { now: Date.now }));
    const timersBefore = activeTimers();
    const outcome = await web.search('pi 5', MARKET, {
      purpose: { kind: 'user_search' },
      deadline: Date.now() + 40 * 86_400_000,
      signal: new AbortController().signal,
    });
    expect(outcome.status).toBe('answered');
    expect(activeTimers()).toBeLessThanOrEqual(timersBefore);
  });
});

describe('engines an answer names that its provider does not list (P2-V3-f2)', () => {
  const other = (i: number) => `other ${i}`;
  /** `n` of them, two hits by the last two; `duckduckgo`, the provider's own, found nothing. */
  const naming = (n: number) =>
    fake('searxng-external', ['duckduckgo'], () => ({
      ok: true,
      hits: [n - 1, n - 2].map((i) => hit(`https://a.example/p/${i}`, other(i))),
      engines: [
        { engine: 'duckduckgo', status: 'empty', hits: 0 },
        ...Array.from({ length: n }, (_, i) => ({
          ...{ engine: other(i), status: 'answered' as const, hits: 1 },
        })),
      ],
    }));
  const key = (i: number) => `searxng-external:${other(i)}`;
  const upTo = (n: number) => Array.from({ length: n }, (_, i) => key(i));

  it.each([
    ['reports each of 50', 50, upTo(50)],
    ['reports 50 of 51, those with a hit kept first', 51, [...upTo(48), key(49), key(50)]],
    ['reports 50 of 5,000', 5_000, [...upTo(48), key(4_998), key(4_999)]],
  ])('%s, live and from the cache', async (_, n, expected) => {
    const web = createWebSearch(deps([naming(n)]));
    const outcome = await web.search('pi 5', MARKET, options());
    expect(outcome.engines.map((e) => e.engine)).toEqual([
      'searxng-external:duckduckgo',
      ...expected,
    ]);
    const cached = await web.search('pi 5', MARKET, options());
    expect(cached.fromCache).not.toBeNull();
    expect(cached.hits).toEqual(outcome.hits);
    expect(cached.engines.map((e) => e.engine)).toEqual(expected);
  });

  it('are as many from an entry cached before there was a bound', async () => {
    const cache = memoryQueryCache();
    const engines = Array.from({ length: 5_000 }, (_, i) => other(i));
    const hits = [hit('https://a.example/p', other(4_999))];
    cache.put(entry('searxng-external', ['duckduckgo'], 'pi 5'), { hits, engines, fetchedAt: T0 });
    const outcome = await createWebSearch(deps([naming(1)], { cache })).search(
      ...(['pi 5', MARKET, options()] as const),
    );
    expect(outcome.fromCache).not.toBeNull();
    expect(outcome.engines.map((e) => e.engine)).toEqual([...upTo(49), key(4_999)]);
  });
});

describe('a stop between the tokens and the request', () => {
  it('gives the tokens back and reports the provider not tried, its engines not asked', async () => {
    const controller = new AbortController();
    const inner = memoryBucketStore();
    // The cancel lands while the last engine's token is taken.
    const buckets = {
      read: inner.read,
      update<T>(engine: string, fn: Parameters<typeof inner.update<T>>[1]): T {
        const result = inner.update(engine, fn);
        if (engine === 'searxng:brave') controller.abort();
        return result;
      },
    };
    const first = fake('searxng', ['duckduckgo', 'brave'], answering('https://a.example/p'));
    const second = fake('tavily', ['tavily'], answering('https://b.example/p'));
    const outcome = await createWebSearch(deps([first, second], { buckets })).search(
      'pi 5',
      MARKET,
      options({ signal: controller.signal }),
    );
    expect(outcome.status).toBe('cancelled');
    expect(first.calls).toHaveLength(0);
    expect(outcome.providers).toEqual([
      { provider: 'searxng', status: 'not_tried', reason: null },
      { provider: 'tavily', status: 'not_tried', reason: null },
    ]);
    expect(outcome.engines).toEqual([]);
    expect(inner.read('searxng:duckduckgo')?.tokens).toBe(BUCKET_CAPACITY);
    expect(inner.read('searxng:brave')?.tokens).toBe(BUCKET_CAPACITY);
  });
});

describe('the reported back-off', () => {
  it('is the instant stored, when a longer back-off was already running', async () => {
    const buckets = memoryBucketStore();
    const first = fake('searxng', ['duckduckgo'], (req) => {
      // Another search backs the engine off for an hour while this one is in flight.
      backOffEngine(buckets, 'searxng:duckduckgo', T0 + 3_600_000, T0);
      return {
        ok: true,
        hits: [],
        engines: req.engines.map((engine) => ({
          engine,
          status: 'throttled' as const,
          reason: 'too_many_requests' as const,
          hits: 0,
        })),
      };
    });
    const outcome = await createWebSearch(deps([first], { buckets })).search(
      'pi 5',
      MARKET,
      options(),
    );
    expect(buckets.read('searxng:duckduckgo')?.backoffUntil).toBe(T0 + 3_600_000);
    expect(outcome.engines[0]?.backoffUntil).toBe('2026-12-07T10:00:00.000Z');
  });
});

describe('a deadline that is not a finite number', () => {
  it('is refused before anything is sent', async () => {
    const first = fake('searxng', ['duckduckgo'], answering('https://a.example/p'));
    const web = createWebSearch(deps([first]));
    for (const deadline of [Number.POSITIVE_INFINITY, Number.NaN, '9' as unknown as number]) {
      expect(await web.search('pi 5', MARKET, options({ deadline }))).toMatchObject({
        status: 'refused',
        reason: 'purpose',
        hits: [],
      });
    }
    expect(first.calls).toHaveLength(0);
  });
});

describe('an engine that held no token', () => {
  it('has its hits dropped and keeps its skipped report; an engine the provider does not list is kept', async () => {
    const cache = memoryQueryCache();
    const policy = { capacity: 1, refillMs: 3_600_000 };
    const buckets = memoryBucketStore();
    // An instance that ignores `engines=` and answers from every engine it has.
    const ignoresEngines = fake('searxng', ['duckduckgo', 'brave'], () => ({
      ok: true,
      hits: [
        hit('https://brave.example/p', 'brave'),
        hit('https://ddg.example/p', 'duckduckgo'),
        hit('https://bing.example/p', 'bing'),
      ],
      engines: [
        { engine: 'duckduckgo', status: 'answered', hits: 1 },
        { engine: 'brave', status: 'answered', hits: 1 },
        { engine: 'bing', status: 'answered', hits: 1 },
      ],
    }));
    const web = createWebSearch(deps([ignoresEngines], { cache, buckets, bucketPolicy: policy }));
    // Brave's only token is spent elsewhere.
    await createWebSearch(
      deps([fake('searxng', ['brave'], answering('https://x.example/p'))], {
        buckets,
        bucketPolicy: policy,
      }),
    ).search('spend', MARKET, options());

    const outcome = await web.search('pi 5', MARKET, options());
    expect(ignoresEngines.calls[0]?.engines).toEqual(['duckduckgo']);
    expect(outcome.hits.map((h) => [h.url, h.engine])).toEqual([
      ['https://ddg.example/p', 'searxng:duckduckgo'],
      ['https://bing.example/p', 'searxng:bing'],
    ]);
    expect(outcome.engines.map((e) => [e.engine, e.status, e.hits])).toEqual([
      ['searxng:duckduckgo', 'answered', 1],
      ['searxng:brave', 'skipped_no_tokens', 0],
      ['searxng:bing', 'answered', 1],
    ]);
    const cached = cache.get(entry('searxng', ['duckduckgo', 'brave'], 'pi 5'), clock.now());
    expect(cached?.hits.map((h) => h.engine)).toEqual(['duckduckgo', 'bing']);
    expect(cached?.engines).toEqual(['duckduckgo', 'bing']);
  });

  it('answers nothing when the only hits came from engines that held no token', async () => {
    const cache = memoryQueryCache();
    const buckets = memoryBucketStore();
    const policy = { capacity: 1, refillMs: 3_600_000 };
    const braveOnly = fake('searxng', ['duckduckgo', 'brave'], (req) => ({
      ok: true,
      hits: [hit('https://brave.example/p', 'brave')],
      engines: [
        ...req.engines.map((engine) => ({ engine, status: 'empty' as const, hits: 0 })),
        { engine: 'brave', status: 'answered' as const, hits: 1 },
      ],
    }));
    const web = createWebSearch(deps([braveOnly], { cache, buckets, bucketPolicy: policy }));
    await createWebSearch(
      deps([fake('searxng', ['brave'], answering('https://x.example/p'))], {
        buckets,
        bucketPolicy: policy,
      }),
    ).search('spend', MARKET, options());
    const outcome = await web.search('pi 5', MARKET, options());
    expect(outcome.hits).toEqual([]);
    expect(outcome.status).toBe('no_answer');
    expect(outcome.engines.find((e) => e.engine === 'searxng:brave')?.status).toBe(
      'skipped_no_tokens',
    );
    expect(cache.get(entry('searxng', ['duckduckgo', 'brave'], 'pi 5'), clock.now())).toBeNull();
  });
});

describe('a cached entry', () => {
  it('with no valid hit left after cleaning is a cache miss', async () => {
    const cache = memoryQueryCache();
    cache.put(entry('searxng', ['duckduckgo'], 'pi 5'), {
      hits: [hit('javascript:alert(1)', 'duckduckgo'), hit('/relative', 'duckduckgo')],
      engines: ['duckduckgo'],
      fetchedAt: T0 - 1_000,
    });
    const first = fake('searxng', ['duckduckgo'], answering('https://a.example/p'));
    const outcome = await createWebSearch(deps([first], { cache })).search(
      'pi 5',
      MARKET,
      options(),
    );
    expect(first.calls).toHaveLength(1);
    expect(outcome.fromCache).toBeNull();
    expect(outcome.hits.map((h) => h.url)).toEqual(['https://a.example/p']);
  });
});

describe('provider ids', () => {
  it('refuses an id that starts with catalog or shopify: nothing from the Catalog is stored here', () => {
    for (const id of ['catalog', 'catalog-ucp', 'shopify', 'shopify_catalog']) {
      expect(() => createWebSearch(deps([fake(id, ['x'], answering())])), id).toThrow(RangeError);
    }
    expect(() => createWebSearch(deps([fake('searxng', ['x'], answering())]))).not.toThrow();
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
        [['yahoo', 'too many requests']],
      ),
    }));
    temp = tempDatabase();
  });
  afterEach(async () => {
    await server.close();
    temp.dispose();
  });

  it('answers, backs Yahoo off in the table and caches the answer across a restart', async () => {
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
      ['searxng:yahoo', 'throttled'],
      ['searxng:bing', 'empty'],
    ]);
    expect(server.seen[0]?.url.searchParams.get('engines')).toBe('duckduckgo,yahoo,bing');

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
    expect(other.engines.find((e) => e.engine === 'searxng:yahoo')?.status).toBe('skipped_backoff');
    expect(server.seen[1]?.url.searchParams.get('engines')).toBe('duckduckgo,bing');
  });

  it('keeps a hit an asked engine also found when the instance answered from an engine with no token', async () => {
    // An instance that ignores `engines=`: Yahoo is backing off and was not asked.
    server.script(() => ({
      body: searxngBody([
        { url: 'https://s1.example/p/1', engine: 'yahoo', engines: ['yahoo', 'duckduckgo'] },
        { url: 'https://s2.example/p/2', engine: 'yahoo', engines: ['yahoo', 'duckduckgo'] },
        { url: 'https://s3.example/p/3', engine: 'duckduckgo', engines: ['duckduckgo', 'yahoo'] },
        { url: 'https://s4.example/p/4', engine: 'yahoo' },
      ]),
    }));
    const buckets = memoryBucketStore();
    backOffEngine(buckets, 'searxng:yahoo', T0 + 600_000, T0);
    const web = createWebSearch(
      deps([createSearxngProvider({ id: 'searxng', baseUrl: server.origin })], { buckets }),
    );
    const outcome = await web.search('pi 5', MARKET, options());
    expect(server.seen[0]?.url.searchParams.get('engines')).toBe('duckduckgo,bing');
    expect(outcome.hits.map((h) => [h.url, h.engine])).toEqual([
      ['https://s1.example/p/1', 'searxng:duckduckgo'],
      ['https://s2.example/p/2', 'searxng:duckduckgo'],
      ['https://s3.example/p/3', 'searxng:duckduckgo'],
    ]);
    expect(outcome.engines.map((e) => [e.engine, e.status, e.hits])).toEqual([
      ['searxng:duckduckgo', 'answered', 3],
      ['searxng:yahoo', 'skipped_backoff', 0],
      ['searxng:bing', 'empty', 0],
    ]);
  });

  it('falls through, sending nothing to SearXNG, when the query is only SearXNG syntax marks', async () => {
    const second = fake('tavily', ['tavily'], answering('https://b.example/p'));
    const web = createWebSearch(
      deps([createSearxngProvider({ id: 'searxng', baseUrl: server.origin }), second]),
    );
    const outcome = await web.search('! ? : < !!', MARKET, options());
    expect(server.seen).toHaveLength(0);
    expect(outcome.provider).toBe('tavily');
    expect(second.calls[0]?.query).toBe('! ? : < !!');
    expect(outcome.providers[0]).toEqual({
      provider: 'searxng',
      status: 'fell_through',
      reason: 'internal',
    });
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

  it('rests a keyed engine for an hour after its key is refused or out of quota', async () => {
    const cases: Array<[number, 'tavily' | 'exa', string]> = [
      [401, 'tavily', 'unauthorized'],
      [403, 'tavily', 'unauthorized'],
      [432, 'tavily', 'quota'],
      [401, 'exa', 'unauthorized'],
      [402, 'exa', 'quota'],
    ];
    for (const [status, id, reason] of cases) {
      clock.set(T0);
      server.seen.length = 0;
      server.script(() => ({ status, body: { error: 'no' } }));
      const key = secretKey('k-SECRET-123');
      if (key === null) throw new Error('key');
      const endpoint = `${server.origin}/search`;
      const provider =
        id === 'tavily'
          ? createTavilyProvider({ key, endpoint })
          : createExaProvider({ key, endpoint });
      const buckets = memoryBucketStore();
      const web = createWebSearch(deps([provider], { buckets }));
      const outcome = await web.search('pi 5', MARKET, options());
      expect(outcome.engines, `${id} ${status}`).toEqual([
        {
          engine: id,
          provider: id,
          status: 'errored',
          reason,
          hits: 0,
          backoffUntil: '2026-12-07T10:00:00.000Z',
        },
      ]);
      clock.advance(3_600_000 - 1);
      const resting = await web.search('pi 6', MARKET, options());
      expect(resting.engines[0]?.status).toBe('skipped_backoff');
      expect(server.seen).toHaveLength(1);
      clock.advance(1);
      await web.search('pi 7', MARKET, options());
      expect(server.seen).toHaveLength(2);
    }
  });
});
