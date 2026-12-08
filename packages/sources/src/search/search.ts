// The web-search interface the fast-search pipeline calls (S§5.3, S§5.6 step 2): ordered providers,
// a token bucket per engine, the 24-hour cache, the caller's purpose, and a report of every engine.
//
// For each provider in the configured order (the add-on, an external SearXNG, then Tavily or Exa):
// 1. its cached answer, if one is fresh, is the outcome: no token is taken and no request is sent;
// 2. each of its engines takes a token, unless it is backing off or its bucket is empty, in which
//    case it is skipped and not asked; a provider with no engine left is skipped;
// 3. it is asked, with the engines that hold a token, under the caller's deadline and signal.
//
// Falling through: the next provider is tried when this one was skipped, or its request failed
// (network, HTTP status, redirect, body, timeout), or it returned no hit while at least one of its
// engines did not answer (throttled, timed out, errored or skipped). A provider that returned hits
// is the answer, even when some of its engines failed (they are in the report). A provider whose
// every engine answered and found nothing is the answer too ("empty"): the query found nothing, and
// spending a user's key on it would find nothing more. No provider is tried after the deadline or a
// cancel. An engine that refused (TooManyRequests, a CAPTCHA, access denied) backs off for 600 s,
// or for a longer Retry-After up to an hour. Only an answer with hits is cached.
import {
  type BucketPolicy,
  type BucketStore,
  backOffEngine,
  DEFAULT_BUCKET_POLICY,
  ENGINE_BACKOFF_MS,
  engineKey,
  MAX_ENGINE_BACKOFF_MS,
  type TokenAdmission,
  takeToken,
} from './bucket.ts';
import type { CachedAnswer, CacheKey, QueryCache, StoredHit } from './cache.ts';
import { normaliseMarket, normaliseQuery } from './normalise.ts';
import { checkPurpose, type RediscoveryLedger } from './purpose.ts';
import { PROVIDER_ID } from './searxng.ts';
import type {
  EngineAnswer,
  EngineReport,
  ProviderAnswer,
  ProviderReport,
  SearchMarket,
  SearchOptions,
  SearchProvider,
  WebSearchHit,
  WebSearchOutcome,
  WebSearchRefusal,
  WebSearchStatus,
} from './types.ts';

/** At most this many hits are kept from one answer. */
export const MAX_HITS = 50;
const MAX_TITLE = 300;
const MAX_SNIPPET = 500;
const MAX_URL = 2_048;

export interface WebSearchDeps {
  /** In the order they are tried. */
  readonly providers: readonly SearchProvider[];
  readonly buckets: BucketStore;
  readonly cache: QueryCache;
  readonly rediscovery: RediscoveryLedger;
  readonly now: () => number;
  /** Every engine's bucket. Default: 20 queries an hour. */
  readonly bucketPolicy?: BucketPolicy;
}

export interface WebSearch {
  /** Never throws: every failure is a status of the outcome. */
  search(query: string, market: SearchMarket, options: SearchOptions): Promise<WebSearchOutcome>;
}

const INVISIBLE = /[\p{Cc}\p{Cf}]/gu;

/** One line of plain text, at most `max` code points. Nothing in it is interpreted. */
function plain(value: string, max: number): string {
  const line = value.replace(INVISIBLE, ' ').replace(/\s+/gu, ' ').trim();
  const points = [...line];
  return points.length > max ? points.slice(0, max).join('') : line;
}

/** An absolute http(s) URL without user-info, in its parsed form; or null. */
function hitUrl(value: string): string | null {
  if (value.length > MAX_URL) return null;
  try {
    const url = new URL(value);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
    if (url.hostname === '' || url.username !== '' || url.password !== '') return null;
    return url.href.length > MAX_URL ? null : url.href;
  } catch {
    return null;
  }
}

/** The provider's hits as stored hits: valid links once each, bounded plain text, at most 50. */
function cleanHits(hits: readonly unknown[]): StoredHit[] {
  const out: StoredHit[] = [];
  const seen = new Set<string>();
  for (const item of Array.isArray(hits) ? hits : []) {
    if (out.length >= MAX_HITS) break;
    if (typeof item !== 'object' || item === null) continue;
    const { url, title, snippet, engine } = item as Record<string, unknown>;
    if (typeof url !== 'string' || typeof engine !== 'string' || engine === '') continue;
    const href = hitUrl(url);
    if (href === null || seen.has(href)) continue;
    seen.add(href);
    out.push({
      url: href,
      title: plain(typeof title === 'string' ? title : '', MAX_TITLE),
      snippet: plain(typeof snippet === 'string' ? snippet : '', MAX_SNIPPET),
      engine,
    });
  }
  return out;
}

function iso(ms: number): string {
  return new Date(Math.ceil(ms)).toISOString();
}

function asHits(provider: string, hits: readonly StoredHit[]): WebSearchHit[] {
  return hits.map((h) => ({ ...h, engine: engineKey(provider, h.engine), provider }));
}

function report(
  provider: string,
  engine: string,
  status: EngineReport['status'],
  extra: Partial<Pick<EngineReport, 'reason' | 'hits' | 'backoffUntil'>> = {},
): EngineReport {
  return {
    engine: engineKey(provider, engine),
    provider,
    status,
    reason: extra.reason ?? null,
    hits: extra.hits ?? 0,
    backoffUntil: extra.backoffUntil ?? null,
  };
}

function validAnswer(value: unknown): value is ProviderAnswer {
  if (typeof value !== 'object' || value === null) return false;
  const a = value as Record<string, unknown>;
  return typeof a.ok === 'boolean' && Array.isArray(a.hits) && Array.isArray(a.engines);
}

/** The web search over `deps.providers`. Throws a RangeError for a provider list it cannot use. */
export function createWebSearch(deps: WebSearchDeps): WebSearch {
  const ids = new Set<string>();
  for (const p of deps.providers) {
    if (!PROVIDER_ID.test(p.id) || ids.has(p.id) || p.engines.length === 0) {
      throw new RangeError('providers need distinct ids ([a-z0-9][a-z0-9_-]*) and an engine each');
    }
    ids.add(p.id);
  }
  const policy = deps.bucketPolicy ?? DEFAULT_BUCKET_POLICY;

  async function run(
    query: string,
    market: SearchMarket,
    options: SearchOptions,
  ): Promise<WebSearchOutcome> {
    const { now } = deps;
    const providers: ProviderReport[] = [];
    const engines: EngineReport[] = [];
    let key = '';
    let normalMarket: SearchMarket | null = null;
    const end = (
      status: WebSearchStatus,
      over: Partial<Omit<WebSearchOutcome, 'status' | 'reason'>> & {
        reason?: WebSearchRefusal;
      } = {},
    ): WebSearchOutcome => ({
      status,
      reason: over.reason ?? null,
      query: key,
      market: normalMarket,
      hits: over.hits ?? [],
      provider: over.provider ?? null,
      fromCache: over.fromCache ?? null,
      providers,
      engines,
    });

    const admittedPurpose = checkPurpose(options?.purpose, deps.rediscovery, now());
    if (!admittedPurpose.ok) return end('refused', { reason: admittedPurpose.reason });
    const normalised = normaliseQuery(query);
    if (normalised === null) return end('invalid', { reason: 'query' });
    key = normalised;
    normalMarket = normaliseMarket(market);
    if (normalMarket === null) return end('invalid', { reason: 'market' });
    const { deadline, signal } = options;
    if (!(signal instanceof AbortSignal)) return end('refused', { reason: 'purpose' });
    if (signal.aborted) return end('cancelled');
    if (!(deadline > now())) return end('timed_out');
    if (admittedPurpose.watchId !== null) deps.rediscovery.record(admittedPurpose.watchId, now());

    const searchMarket = normalMarket;
    let stop: 'timed_out' | 'cancelled' | null = null;
    const stopNow = (): 'timed_out' | 'cancelled' | null =>
      signal.aborted ? 'cancelled' : now() >= deadline ? 'timed_out' : null;
    const rest = (from: number) => {
      for (const p of deps.providers.slice(from)) {
        providers.push({ provider: p.id, status: 'not_tried', reason: null });
      }
    };

    for (const [index, provider] of deps.providers.entries()) {
      stop = stop ?? stopNow();
      if (stop !== null) {
        rest(index);
        break;
      }
      const id = provider.id;

      // 1. The cache: no token, no request.
      const cacheKey: CacheKey = {
        provider: id,
        queryKey: key,
        country: searchMarket.country,
        language: searchMarket.language,
      };
      let cached: CachedAnswer | null = null;
      try {
        cached = deps.cache.get(cacheKey, now());
      } catch {
        cached = null;
      }
      if (cached !== null && cached.hits.length > 0) {
        const hits = cleanHits(cached.hits);
        for (const engine of cached.engines) {
          const count = hits.filter((h) => h.engine === engine).length;
          engines.push(report(id, engine, 'cached', { hits: count }));
        }
        providers.push({ provider: id, status: 'cached', reason: null });
        rest(index + 1);
        return end('answered', {
          hits: asHits(id, hits),
          provider: id,
          fromCache: { fetchedAt: iso(cached.fetchedAt) },
        });
      }

      // 2. A token per engine.
      const skipped = new Map<string, EngineReport>();
      const admitted: string[] = [];
      for (const engine of provider.engines) {
        let admission: TokenAdmission | null;
        try {
          admission = takeToken(deps.buckets, engineKey(id, engine), now(), policy);
        } catch {
          admission = null;
        }
        if (admission === null) {
          skipped.set(engine, report(id, engine, 'errored', { reason: 'internal' }));
        } else if (admission.kind === 'backoff') {
          skipped.set(
            engine,
            report(id, engine, 'skipped_backoff', { backoffUntil: iso(admission.until) }),
          );
        } else if (admission.kind === 'empty') {
          skipped.set(engine, report(id, engine, 'skipped_no_tokens'));
        } else {
          admitted.push(engine);
        }
      }
      if (admitted.length === 0) {
        for (const engine of provider.engines) {
          const r = skipped.get(engine);
          if (r !== undefined) engines.push(r);
        }
        providers.push({ provider: id, status: 'skipped', reason: 'no_engine_available' });
        continue;
      }

      // 3. The request.
      let answer: ProviderAnswer;
      try {
        const reply: unknown = await provider.query({
          query: key,
          market: searchMarket,
          engines: admitted,
          deadline,
          signal,
          now,
        });
        if (!validAnswer(reply)) throw new TypeError('not a provider answer');
        answer = reply;
      } catch {
        answer = {
          ok: false,
          reason: 'internal',
          hits: [],
          engines: admitted.map((engine) => ({
            engine,
            status: 'errored',
            reason: 'internal',
            hits: 0,
          })),
        };
      }

      const byEngine = new Map<string, EngineAnswer>();
      for (const e of answer.engines) {
        if (typeof e === 'object' && e !== null && typeof e.engine === 'string') {
          byEngine.set(e.engine, e);
        }
      }
      const at = now();
      const answered: string[] = [];
      const reportOf = (engine: string, e: EngineAnswer): EngineReport => {
        let backoffUntil: string | null = null;
        if (e.status === 'throttled' && provider.engines.includes(engine)) {
          const wait = Math.min(
            MAX_ENGINE_BACKOFF_MS,
            Math.max(ENGINE_BACKOFF_MS, e.retryAfterMs ?? 0),
          );
          try {
            backOffEngine(deps.buckets, engineKey(id, engine), at + wait, at, policy);
            backoffUntil = iso(at + wait);
          } catch {
            backoffUntil = null;
          }
        }
        if (e.status === 'answered') answered.push(engine);
        return report(id, engine, e.status, {
          reason: e.reason ?? null,
          hits: Number.isSafeInteger(e.hits) && e.hits > 0 ? e.hits : 0,
          backoffUntil,
        });
      };
      for (const engine of provider.engines) {
        const skip = skipped.get(engine);
        if (skip !== undefined) {
          engines.push(skip);
          continue;
        }
        const e = byEngine.get(engine) ?? {
          engine,
          status: 'errored' as const,
          reason: 'internal' as const,
          hits: 0,
        };
        engines.push(reportOf(engine, e));
      }
      for (const [engine, e] of byEngine) {
        if (!provider.engines.includes(engine) && e.status === 'answered') {
          engines.push(reportOf(engine, e));
        }
      }

      const hits = cleanHits(answer.hits);
      if (hits.length > 0) {
        try {
          deps.cache.put(cacheKey, { hits, engines: answered, fetchedAt: at });
        } catch {
          // The answer stands; only the cache missed it.
        }
        providers.push({ provider: id, status: 'answered', reason: null });
        rest(index + 1);
        return end('answered', { hits: asHits(id, hits), provider: id });
      }
      const everyEngineEmpty =
        answer.ok &&
        skipped.size === 0 &&
        admitted.every((engine) => byEngine.get(engine)?.status === 'empty');
      if (everyEngineEmpty) {
        providers.push({ provider: id, status: 'empty', reason: null });
        rest(index + 1);
        return end('empty', { provider: id });
      }
      providers.push({
        provider: id,
        status: 'fell_through',
        reason: answer.ok ? 'no_engine_answered' : (answer.reason ?? 'internal'),
      });
    }

    return end(stop ?? stopNow() ?? 'no_answer');
  }

  return {
    async search(query, market, options) {
      try {
        return await run(query, market, options);
      } catch {
        // Not expected: every step above handles its own failures. Still no exception out.
        return {
          status: 'no_answer',
          reason: null,
          query: '',
          market: null,
          hits: [],
          provider: null,
          fromCache: null,
          providers: [],
          engines: [],
        };
      }
    },
  };
}
