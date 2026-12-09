// The token bucket of each search engine (S§5.3: "Token bucket per engine starting at 20
// queries/hour"; migration 0010 `search_engine_bucket`) and the back-off after a refusal. The level
// is whole queries and the refill is exact in integers: a refill adds floor(elapsed / interval)
// tokens, up to the bucket's size, and moves refilledAt on by that many whole intervals (to now when
// the bucket is full).
//
// Two stores behind one interface, as packages/fetch keeps its pacing: in memory (tests) and SQLite
// (sqlite.ts). A take is one synchronous read-modify-write (`update`), inside a BEGIN IMMEDIATE
// transaction on SQLite, so concurrent searches in this process, and another connection to the same
// file, never overdraw a bucket.

/** A new bucket's size and the most it holds: 20 queries… */
export const BUCKET_CAPACITY = 20;
/** …an hour: one query comes back every three minutes. */
export const BUCKET_REFILL_MS = 3_600_000 / BUCKET_CAPACITY;
/** An engine that refused (TooManyRequests, a CAPTCHA, access denied) is not asked for 600 s. */
export const ENGINE_BACKOFF_MS = 600_000;
/** A Retry-After longer than the back-off is honoured, up to this. */
export const MAX_ENGINE_BACKOFF_MS = 3_600_000;
/**
 * An engine whose key was refused or whose quota is spent (a keyed provider's `unauthorized` or
 * `quota`) is not asked for an hour, so a bad key is sent once an hour, not with every query its
 * bucket allows.
 */
export const KEY_REJECTED_BACKOFF_MS = 3_600_000;

export interface BucketPolicy {
  /** The bucket's size, in whole queries. */
  readonly capacity: number;
  /** One query comes back per interval. */
  readonly refillMs: number;
}

export const DEFAULT_BUCKET_POLICY: BucketPolicy = {
  capacity: BUCKET_CAPACITY,
  refillMs: BUCKET_REFILL_MS,
};

/** One engine's bucket. Instants are epoch ms. */
export interface BucketRow {
  readonly tokens: number;
  readonly refilledAt: number;
  readonly backoffUntil: number | null;
}

/** Where the buckets are kept. `update` is atomic: no other update of any engine interleaves. */
export interface BucketStore {
  read(engine: string): BucketRow | null;
  update<T>(engine: string, fn: (row: BucketRow | null) => { row: BucketRow; result: T }): T;
}

/** The bucket key of a provider's engine: `searxng:brave`; a single-engine provider is `tavily`. */
export function engineKey(provider: string, engine: string): string {
  return engine === provider ? provider : `${provider}:${engine}`;
}

/** Throws a RangeError for a key the table would refuse (CHECK: 1 to 128 characters). */
export function assertEngineKey(engine: string): void {
  if (typeof engine !== 'string' || engine === '' || [...engine].length > 128) {
    throw new RangeError('not an engine key (1 to 128 characters)');
  }
}

function assertPolicy(policy: BucketPolicy): void {
  if (
    !Number.isSafeInteger(policy.capacity) ||
    policy.capacity < 1 ||
    policy.capacity > 1_000_000 ||
    !Number.isSafeInteger(policy.refillMs) ||
    policy.refillMs < 1
  ) {
    throw new RangeError('a bucket policy needs a whole size (1 to 1,000,000) and interval (ms)');
  }
}

/** The row brought up to date at `now`. Pure. */
export function refillBucket(row: BucketRow, now: number, policy: BucketPolicy): BucketRow {
  const at = Math.ceil(now);
  // A clock that went back: nothing is added, and the refill counts from now.
  if (at < row.refilledAt) {
    return { ...row, tokens: Math.min(row.tokens, policy.capacity), refilledAt: at };
  }
  const intervals = Math.floor((at - row.refilledAt) / policy.refillMs);
  const tokens = Math.min(policy.capacity, row.tokens + intervals);
  const refilledAt = tokens >= policy.capacity ? at : row.refilledAt + intervals * policy.refillMs;
  return { tokens, refilledAt, backoffUntil: row.backoffUntil };
}

function fresh(now: number, policy: BucketPolicy): BucketRow {
  return { tokens: policy.capacity, refilledAt: Math.ceil(now), backoffUntil: null };
}

export type TokenAdmission =
  | { readonly kind: 'admitted' }
  | { readonly kind: 'backoff'; readonly until: number }
  | { readonly kind: 'empty'; readonly nextTokenAt: number };

/** Takes one query from the engine's bucket, unless it is backing off or empty. */
export function takeToken(
  store: BucketStore,
  engine: string,
  now: number,
  policy: BucketPolicy = DEFAULT_BUCKET_POLICY,
): TokenAdmission {
  assertEngineKey(engine);
  assertPolicy(policy);
  return store.update<TokenAdmission>(engine, (stored) => {
    const row = refillBucket(stored ?? fresh(now, policy), now, policy);
    if (row.backoffUntil !== null && Math.ceil(now) < row.backoffUntil) {
      return { row, result: { kind: 'backoff', until: row.backoffUntil } };
    }
    if (row.tokens < 1) {
      return { row, result: { kind: 'empty', nextTokenAt: row.refilledAt + policy.refillMs } };
    }
    return { row: { ...row, tokens: row.tokens - 1 }, result: { kind: 'admitted' } };
  });
}

/**
 * The engine backs off until `until` (a back-off already running longer is kept). Returns the
 * instant stored, which is what a report shows.
 */
export function backOffEngine(
  store: BucketStore,
  engine: string,
  until: number,
  now: number,
  policy: BucketPolicy = DEFAULT_BUCKET_POLICY,
): number {
  assertEngineKey(engine);
  assertPolicy(policy);
  return store.update(engine, (stored) => {
    const row = refillBucket(stored ?? fresh(now, policy), now, policy);
    const target = Math.ceil(until);
    const backoffUntil = row.backoffUntil === null ? target : Math.max(row.backoffUntil, target);
    return { row: { ...row, backoffUntil }, result: backoffUntil };
  });
}

/**
 * Gives back one query taken for a request that was not sent: one token more, never above the
 * bucket's size. A back-off is kept. One atomic `update`, as a take is.
 */
export function returnToken(
  store: BucketStore,
  engine: string,
  now: number,
  policy: BucketPolicy = DEFAULT_BUCKET_POLICY,
): void {
  assertEngineKey(engine);
  assertPolicy(policy);
  store.update(engine, (stored) => {
    const row = refillBucket(stored ?? fresh(now, policy), now, policy);
    const tokens = Math.min(policy.capacity, row.tokens + 1);
    const refilledAt = tokens >= policy.capacity ? Math.ceil(now) : row.refilledAt;
    return { row: { ...row, tokens, refilledAt }, result: undefined };
  });
}

/** A BucketStore in process memory. */
export function memoryBucketStore(): BucketStore & {
  readonly rows: ReadonlyMap<string, BucketRow>;
} {
  const rows = new Map<string, BucketRow>();
  return {
    rows,
    read: (engine) => rows.get(engine) ?? null,
    update(engine, fn) {
      assertEngineKey(engine);
      const { row, result } = fn(rows.get(engine) ?? null);
      rows.set(engine, row);
      return result;
    },
  };
}
