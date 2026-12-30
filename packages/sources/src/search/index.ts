// Web search (S§5.3 "Search-provider interface"): ordered providers, per-engine token buckets, the
// 24-hour query cache, the caller's purpose and the engine report. The service client (service.ts)
// and `revealSecret` stay inside this directory on purpose.
export {
  BUCKET_CAPACITY,
  BUCKET_REFILL_MS,
  type BucketPolicy,
  type BucketRow,
  type BucketStore,
  backOffEngine,
  DEFAULT_BUCKET_POLICY,
  ENGINE_BACKOFF_MS,
  engineKey,
  KEY_REJECTED_BACKOFF_MS,
  MAX_ENGINE_BACKOFF_MS,
  memoryBucketStore,
  refillBucket,
  returnToken,
  type TokenAdmission,
  takeToken,
} from './bucket.ts';
export {
  type CachedAnswer,
  type CacheKey,
  isCatalogProviderId,
  memoryQueryCache,
  type QueryCache,
  SEARCH_CACHE_TTL_MS,
  type StoredHit,
} from './cache.ts';
export { coverageEngineId, engineCoverage } from './coverage.ts';
export { createExaProvider, EXA_ENDPOINT } from './exa.ts';
export type { KeyedConfig } from './keyed.ts';
export { MAX_QUERY_CHARS, normaliseMarket, normaliseQuery } from './normalise.ts';
export {
  MAX_REDISCOVERY_CALLS,
  MAX_REDISCOVERY_SEARCHES_PER_DAY,
  memoryRediscoveryLedger,
  REDISCOVERY_IN_FLIGHT_MS,
  REDISCOVERY_INTERVAL_MS,
  type RediscoveryAdmission,
  type RediscoveryLedger,
} from './purpose.ts';
export {
  createWebSearch,
  MAX_HITS,
  MAX_UNLISTED_ENGINES,
  type WebSearch,
  type WebSearchDeps,
} from './search.ts';
export {
  createSearxngProvider,
  SEARXNG_ADDON_URL,
  SEARXNG_DEFAULT_ENGINES,
  type SearxngConfig,
  searxngLanguage,
  searxngQueryText,
} from './searxng.ts';
export { SecretKey, secretKey } from './secret.ts';
export { purgeSearchCache, sqliteBucketStore, sqliteQueryCache } from './sqlite.ts';
export { createTavilyProvider, TAVILY_ENDPOINT, tavilyCountry } from './tavily.ts';
export * from './types.ts';
