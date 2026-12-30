// The web-search interface the fast-search pipeline calls (S§5.3, S§5.6 step 2): ordered providers,
// a token bucket per engine, the 24-hour cache, the caller's purpose, and a report of every engine.
//
// For each provider in the configured order (the add-on, an external SearXNG, then Tavily or Exa):
// 1. its cached answer, if one is fresh and has a valid hit, is the outcome: no token is taken and
//    no request is sent;
// 2. each of its engines takes a token, unless it is backing off or its bucket is empty, in which
//    case it is skipped and not asked; a provider with no engine left is skipped; when the
//    deadline or a cancel came while the tokens were taken, they are given back and the provider
//    is not tried;
// 3. it is asked, with the engines that hold a token, and raced against the caller's deadline and
//    signal: a provider that does not heed them is cut there all the same (its engines are reported
//    timed out, and its late answer is ignored).
//
// Falling through: the next provider is tried when this one was skipped, or its request failed
// (network, HTTP status, redirect, body, timeout), or it returned no hit while at least one of its
// engines did not answer (throttled, timed out, errored or skipped). A provider that returned hits
// is the answer, even when some of its engines failed (they are in the report). A provider whose
// every engine answered and found nothing is the answer too ("empty"): the query found nothing, and
// spending a user's key on it would find nothing more. No provider is tried after the deadline or a
// cancel. An engine that refused (TooManyRequests, a CAPTCHA, access denied) backs off for 600 s,
// or for a longer Retry-After up to an hour; one whose key was refused or whose quota is spent backs
// off for an hour. Only an answer with hits is cached.
//
// A hit from one of the provider's own engines that was not asked (it held no token, or was backing
// off) is dropped: an instance that ignores `engines=` cannot spend past the buckets, and the report
// that the engine was not asked stays true. A hit from an engine the provider does not list at all
// is kept and reported (an external instance may run engines of its own), at most 50 such engines an
// answer (P2-V3-f2).
import {
  type BucketPolicy,
  type BucketStore,
  backOffEngine,
  DEFAULT_BUCKET_POLICY,
  ENGINE_BACKOFF_MS,
  engineKey,
  KEY_REJECTED_BACKOFF_MS,
  MAX_ENGINE_BACKOFF_MS,
  returnToken,
  type TokenAdmission,
  takeToken,
} from './bucket.ts';
import {
  type CachedAnswer,
  type CacheKey,
  cacheQueryKey,
  isCatalogProviderId,
  type QueryCache,
  type StoredHit,
} from './cache.ts';
import { normaliseMarket, normaliseQuery } from './normalise.ts';
import { checkPurpose, type RediscoveryLedger, type RediscoveryRun } from './purpose.ts';
import { afterMs } from './service.ts';
import {
  type EngineAnswer,
  type EngineReport,
  PROVIDER_ID,
  type ProviderAnswer,
  type ProviderReport,
  type SearchMarket,
  type SearchOptions,
  type SearchProvider,
  type WebSearchHit,
  type WebSearchOutcome,
  type WebSearchRefusal,
  type WebSearchStatus,
} from './types.ts';

/** At most this many hits are kept from one answer. */
export const MAX_HITS = 50;
/**
 * At most this many engines that the provider does not list are reported from one answer (P2-V3-f2).
 * The names are the instance's own text, and each is a source of the search's coverage record, which
 * holds 500: unbounded, a few kilobytes of names on one hit left no room there for the shops. An
 * instance that heeds `engines=` names none, and each hit kept is credited to one engine, so with as
 * many as there are hits kept none loses its engine.
 */
export const MAX_UNLISTED_ENGINES = MAX_HITS;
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

/**
 * The hits as stored hits: valid links once each, from an engine `allowed` takes, bounded plain
 * text, at most 50.
 */
function cleanHits(hits: readonly unknown[], allowed: (engine: string) => boolean): StoredHit[] {
  const out: StoredHit[] = [];
  const seen = new Set<string>();
  for (const item of Array.isArray(hits) ? hits : []) {
    if (out.length >= MAX_HITS) break;
    if (typeof item !== 'object' || item === null) continue;
    const { url, title, snippet, engine } = item as Record<string, unknown>;
    if (typeof url !== 'string' || typeof engine !== 'string' || engine === '') continue;
    if (!allowed(engine)) continue;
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

/**
 * `names` in their order, with at most 50 of those the provider does not list: the ones a kept hit is
 * credited to first, then the first named.
 */
function boundedEngines(
  names: readonly string[],
  listed: readonly string[],
  hits: readonly StoredHit[],
): readonly string[] {
  const unlisted = names.filter((name) => !listed.includes(name));
  if (unlisted.length <= MAX_UNLISTED_ENGINES) return names;
  const credited = new Set(hits.map((h) => h.engine));
  const byUse = [
    ...unlisted.filter((name) => credited.has(name)),
    ...unlisted.filter((name) => !credited.has(name)),
  ];
  const kept = new Set(byUse.slice(0, MAX_UNLISTED_ENGINES));
  return names.filter((name) => listed.includes(name) || kept.has(name));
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

type Raced =
  | { readonly kind: 'answer'; readonly reply: unknown }
  | { readonly kind: 'threw' }
  | { readonly kind: 'stopped'; readonly reason: 'timed_out' | 'cancelled' };

/**
 * `work` raced against the deadline and the signal: whichever comes first. A provider that does
 * not heed them is not waited for, and what it answers later is dropped. The timer and the abort
 * listener are removed as soon as the race is decided.
 */
function raceDeadline(
  work: () => Promise<unknown>,
  deadline: number,
  now: () => number,
  signal: AbortSignal,
): Promise<Raced> {
  return new Promise<Raced>((resolve) => {
    let decided = false;
    let cancelTimer = (): void => undefined;
    const onAbort = (): void => decide({ kind: 'stopped', reason: 'cancelled' });
    function decide(result: Raced): void {
      if (decided) return;
      decided = true;
      cancelTimer();
      signal.removeEventListener('abort', onAbort);
      resolve(result);
    }
    if (signal.aborted) return decide({ kind: 'stopped', reason: 'cancelled' });
    const remaining = deadline - now();
    if (!(remaining > 0)) return decide({ kind: 'stopped', reason: 'timed_out' });
    signal.addEventListener('abort', onAbort, { once: true });
    cancelTimer = afterMs(remaining, () =>
      decide({ kind: 'stopped', reason: signal.aborted ? 'cancelled' : 'timed_out' }),
    );
    let pending: Promise<unknown>;
    try {
      pending = Promise.resolve(work());
    } catch {
      return decide({ kind: 'threw' });
    }
    pending.then(
      (reply) => decide({ kind: 'answer', reply }),
      () => decide({ kind: 'threw' }),
    );
  });
}

/** Every asked engine failed the same way. */
function allFailed(
  engines: readonly string[],
  reason: ProviderAnswer['reason'],
  engine: Pick<EngineAnswer, 'status' | 'reason'>,
): ProviderAnswer {
  return {
    ok: false,
    ...(reason === undefined ? {} : { reason }),
    hits: [],
    engines: engines.map((name) => ({ engine: name, ...engine, hits: 0 })),
  };
}

/** The web search over `deps.providers`. Throws a RangeError for a provider list it cannot use. */
export function createWebSearch(deps: WebSearchDeps): WebSearch {
  const ids = new Set<string>();
  for (const p of deps.providers) {
    if (!PROVIDER_ID.test(p.id) || ids.has(p.id) || p.engines.length === 0) {
      throw new RangeError('providers need distinct ids ([a-z0-9][a-z0-9_-]*) and an engine each');
    }
    // Nothing from the Shopify Global Catalog goes through here: this module caches what it gets.
    if (isCatalogProviderId(p.id)) {
      throw new RangeError('a web-search provider id may not start with catalog or shopify');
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

    const purpose = checkPurpose(options?.purpose);
    if (!purpose.ok) return end('refused', { reason: purpose.reason });
    const normalised = normaliseQuery(query);
    if (normalised === null) return end('invalid', { reason: 'query' });
    key = normalised;
    normalMarket = normaliseMarket(market);
    if (normalMarket === null) return end('invalid', { reason: 'market' });
    const { deadline, signal } = options;
    if (!(signal instanceof AbortSignal)) return end('refused', { reason: 'purpose' });
    // A deadline that is not a finite number is no deadline a request can keep: refused, as options
    // the caller may not give, before anything is sent.
    if (typeof deadline !== 'number' || !Number.isFinite(deadline)) {
      return end('refused', { reason: 'purpose' });
    }
    if (signal.aborted) return end('cancelled');
    if (!(deadline > now())) return end('timed_out');

    // The re-discovery ledger is asked last, so only a search that is sent counts in a run.
    const rediscovery: RediscoveryRun | null = purpose.rediscovery;
    if (rediscovery !== null) {
      let admission: string;
      try {
        admission = deps.rediscovery.admit(rediscovery.watchId, rediscovery.runId, now());
      } catch {
        // A ledger that cannot answer never lets a second run through.
        admission = 'held';
      }
      if (admission === 'run_cap') return end('refused', { reason: 'rediscovery_run_cap' });
      if (admission !== 'admitted') return end('refused', { reason: 'rediscovery_daily' });
    }
    let outcome: WebSearchOutcome | null = null;
    try {
      outcome = await searchProviders(key, normalMarket, deadline, signal, providers, engines, end);
      return outcome;
    } finally {
      if (rediscovery !== null) {
        const used = outcome?.status === 'answered' || outcome?.status === 'empty';
        try {
          deps.rediscovery.settle(rediscovery.watchId, rediscovery.runId, used, now());
        } catch {
          // The outcome stands; a ledger that failed to settle keeps the watch held, never freer.
        }
      }
    }
  }

  async function searchProviders(
    key: string,
    searchMarket: SearchMarket,
    deadline: number,
    signal: AbortSignal,
    providers: ProviderReport[],
    engines: EngineReport[],
    end: (
      status: WebSearchStatus,
      over?: Partial<Omit<WebSearchOutcome, 'status' | 'reason'>>,
    ) => WebSearchOutcome,
  ): Promise<WebSearchOutcome> {
    const { now } = deps;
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

      // 1. The cache: no token, no request. An entry with no valid hit left is a miss.
      const cacheKey: CacheKey = {
        provider: id,
        queryKey: cacheQueryKey(key, id, provider.engines),
        country: searchMarket.country,
        language: searchMarket.language,
      };
      let cached: CachedAnswer | null = null;
      try {
        cached = deps.cache.get(cacheKey, now());
      } catch {
        cached = null;
      }
      const cachedHits = cached === null ? [] : cleanHits(cached.hits, () => true);
      if (cached !== null && cachedHits.length > 0) {
        for (const engine of boundedEngines(cached.engines, provider.engines, cachedHits)) {
          const count = cachedHits.filter((h) => h.engine === engine).length;
          engines.push(report(id, engine, 'cached', { hits: count }));
        }
        providers.push({ provider: id, status: 'cached', reason: null });
        rest(index + 1);
        return end('answered', {
          hits: asHits(id, cachedHits),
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

      // A stop that landed while the tokens were taken: the provider is not asked, the tokens go
      // back, and its engines are not reported (it was not tried).
      stop = stopNow();
      if (stop !== null) {
        for (const engine of admitted) {
          try {
            returnToken(deps.buckets, engineKey(id, engine), now(), policy);
          } catch {
            // The token stays spent; the bucket refills it.
          }
        }
        rest(index);
        break;
      }

      // 3. The request, raced against the deadline and the signal.
      const raced = await raceDeadline(
        () =>
          provider.query({
            query: key,
            market: searchMarket,
            engines: admitted,
            deadline,
            signal,
            now,
          }),
        deadline,
        now,
        signal,
      );
      let answer: ProviderAnswer;
      if (raced.kind === 'stopped') {
        stop = raced.reason;
        answer = allFailed(admitted, raced.reason, {
          status: 'timed_out',
          reason: raced.reason === 'cancelled' ? 'cancelled' : 'deadline',
        });
      } else if (raced.kind === 'answer' && validAnswer(raced.reply)) {
        answer = raced.reply;
      } else {
        answer = allFailed(admitted, 'internal', { status: 'errored', reason: 'internal' });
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
        let wait: number | null = null;
        if (e.status === 'throttled') {
          const asked = Number.isFinite(e.retryAfterMs) ? (e.retryAfterMs as number) : 0;
          wait = Math.min(MAX_ENGINE_BACKOFF_MS, Math.max(ENGINE_BACKOFF_MS, asked));
        } else if (
          e.status === 'errored' &&
          (e.reason === 'unauthorized' || e.reason === 'quota')
        ) {
          wait = KEY_REJECTED_BACKOFF_MS;
        }
        let backoffUntil: string | null = null;
        if (wait !== null && provider.engines.includes(engine)) {
          try {
            // The instant stored: a longer back-off already running is kept, and reported.
            backoffUntil = iso(
              backOffEngine(deps.buckets, engineKey(id, engine), at + wait, at, policy),
            );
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
      // A hit from one of this provider's engines that was not asked is not used, nor cached.
      const hits = cleanHits(
        answer.hits,
        (engine) => admitted.includes(engine) || !provider.engines.includes(engine),
      );
      const unlisted = [...byEngine.values()].filter(
        (e) => !provider.engines.includes(e.engine) && e.status === 'answered',
      );
      const names = unlisted.map((e) => e.engine);
      const reported = new Set(boundedEngines(names, provider.engines, hits));
      for (const e of unlisted) if (reported.has(e.engine)) engines.push(reportOf(e.engine, e));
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
