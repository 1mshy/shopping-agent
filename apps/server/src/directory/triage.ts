import { type Database, schema } from '@agentic-dasher/db';
import type { Fetcher } from '@agentic-dasher/fetch';
import {
  CountryCode,
  FetchOutcomeKind,
  IsShop,
  LanguageTag,
  MinorUnitCurrency,
  PolicyRefusalReason,
  StorePlatform,
} from '@agentic-dasher/shared';
import {
  FINGERPRINT_MAX_REQUESTS,
  fingerprintStore,
  type Market,
  type StoreFingerprint,
} from '@agentic-dasher/sources';
import { eq } from 'drizzle-orm';
import { z } from 'zod';
import { directPlatformEvidence, fingerprintPlatformEvidence } from './storefront.ts';
import { trancoReason, updateTrancoReason } from './trust.ts';

const longExpiry = 30 * 24 * 60 * 60_000;
const retryAfter = 15 * 60_000;
/**
 * How long a fingerprint lasts when its only unanswered probes were refused for their own path
 * (robots.txt, the body cap): asking sooner gets the same refusal (Shopify's default robots.txt
 * always refuses the platform probe under `respect`), so the 15-minute retry would fingerprint
 * such a store again at every lookup. Not the 30-day lifetime either: the record does not know
 * the robots setting it was made under, so a change of that setting shows within this bound.
 */
export const FINGERPRINT_REFUSED_TTL = 24 * 60 * 60_000;
const marketSchema = z.strictObject({
  country: CountryCode,
  currency: MinorUnitCurrency,
  language: LanguageTag,
});
const optionalFlag = z.boolean().nullable();
const optionalRoute = z.string().nullable();
const evidenceSchema = z.strictObject({
  market: marketSchema,
  platform: StorePlatform,
  platformEvidence: z
    .enum(['home_markup', 'prior_read', 'shopify_suggest', 'woo_store_api', 'magento_graphql'])
    .nullable(),
  magentoGeneration: z.union([z.literal(1), z.literal(2)]).nullable(),
  predictiveSearch: optionalFlag,
  productMarkup: optionalFlag,
  storefrontTrust: z
    .strictObject({
      returnPolicy: z.boolean(),
      imprint: z.boolean(),
      postalAddress: z.boolean(),
      prepaymentOnly: z.boolean(),
    })
    .nullable()
    .default(null),
  productSitemap: optionalFlag,
  llmsTxt: optionalFlag,
  ucpCatalogEndpoint: optionalRoute,
  searchAction: optionalRoute,
  openSearchTemplate: optionalRoute,
  wireRequests: z.int().min(0).max(FINGERPRINT_MAX_REQUESTS),
  probes: z
    .array(
      z.strictObject({
        probe: z.enum(['home', 'platform', 'ucp', 'opensearch', 'sitemap', 'llms']),
        outcome: z.union([FetchOutcomeKind, z.literal('other_storefront')]),
        /** Why a `refused_by_policy` probe was refused (absent in records written before it). */
        reason: PolicyRefusalReason.optional(),
      }),
    )
    .max(FINGERPRINT_MAX_REQUESTS),
});
const recordSchema = z.strictObject({
  version: z.literal(1),
  at: z.int(),
  classification: IsShop,
  evidence: evidenceSchema,
});

function classify(e: StoreFingerprint): IsShop {
  if (
    (e.platform !== 'unknown' && e.platform !== 'other') ||
    e.productMarkup ||
    e.productSitemap ||
    e.ucpCatalogEndpoint
  )
    return 'yes';
  // A successful HTTP response from an arbitrary URL is insufficient to establish that a
  // platform is absent. A missing platform endpoint, readable home and missing product
  // sitemap together provide negative evidence.
  return e.productMarkup === false &&
    e.productSitemap === false &&
    e.probes.some((p) => p.probe === 'platform' && p.outcome === 'not_found')
    ? 'no'
    : 'unknown';
}

const pageReasons = {
  returnPolicy: 'Storefront links to a returns policy',
  imprint: 'Storefront links to an imprint or legal notice',
  postalAddress: 'Storefront displays a postal address',
  prepaymentOnly: 'Storefront states prepayment only',
} as const;
/**
 * The store's reasons with this module's page reasons replaced by those the new fingerprint
 * supports. A fingerprint without home evidence (unreadable, refused or another market's home)
 * supports none: the record behind the old ones has just been overwritten.
 */
function updatePageReasons(reasons: unknown, signals: StoreFingerprint['storefrontTrust']) {
  if (!Array.isArray(reasons)) return {};
  const active = Object.entries(pageReasons)
    .filter(([key]) => signals?.[key as keyof typeof pageReasons])
    .map(([, reason]) => reason);
  const owned = new Set<string>(Object.values(pageReasons));
  return { trustReasons: [...reasons.filter((reason) => !owned.has(reason)), ...active] };
}

type Store = typeof schema.store.$inferSelect;
type RecordEntry = z.infer<typeof recordSchema>;
type Probe = RecordEntry['evidence']['probes'][number];

const answered = (p: Probe) => p.outcome === 'ok' || p.outcome === 'not_found';
const pathRefused = (p: Probe) =>
  p.outcome === 'refused_by_policy' && (p.reason === 'robots' || p.reason === 'body_size');
/** Every probe was answered or refused for its own path: asking sooner tells nothing more. */
const settledLook = (r: RecordEntry) =>
  r.evidence.probes.every((p) => answered(p) || pathRefused(p));

function recordKey(origin: string, marketPrefix: string, market: Market): string {
  return JSON.stringify([origin, marketPrefix, market.country, market.currency, market.language]);
}

function unexpired(value: unknown, now: number): Record<string, RecordEntry> {
  const records: Record<string, RecordEntry> = Object.create(null);
  if (!value || typeof value !== 'object' || Array.isArray(value)) return records;
  for (const [key, entry] of Object.entries(value)) {
    const result = recordSchema.safeParse(entry);
    if (!result.success) continue;
    const r = result.data;
    const lifetime = !settledLook(r)
      ? retryAfter
      : r.evidence.probes.some(pathRefused)
        ? FINGERPRINT_REFUSED_TTL
        : r.classification !== 'unknown'
          ? longExpiry
          : retryAfter;
    const age = now - r.at;
    if (age >= 0 && age < lifetime) records[key] = r;
  }
  return records;
}
function knownShop(row: Store): boolean {
  const cache = row.fingerprint;
  return (
    row.isShop === 'yes' &&
    (cache === null ||
      (typeof cache === 'object' && 'confirmedShop' in cache && cache.confirmedShop === true))
  );
}

/**
 * What the last look at a store found for this market, whatever its age (`fingerprint` below asks
 * again once a record has run out). Null: no look at it for this market is kept.
 */
export function lastLook(row: Store, origin: string, market: Market) {
  const records = row.fingerprint;
  if (!records || typeof records !== 'object' || Array.isArray(records)) return null;
  const key = recordKey(origin, row.marketPrefix, market);
  const record = recordSchema.safeParse((records as Record<string, unknown>)[key]);
  if (!record.success) return null;
  const { at, classification, evidence } = record.data;
  return {
    at,
    evidence,
    /** A read confirmed that this is a shop. */
    confirmed: knownShop(row),
    /** What this look alone took it for: a read or another market's look can have told the row more. */
    isShop: classification,
    /** False where a wall, an error or the deadline cut it: a route may be there unseen. */
    ended: settledLook(record.data),
  };
}

export interface DirectoryRequest {
  storeId: number;
  market: Market;
  origin?: string;
  deadline: number;
  signal: AbortSignal;
}
export type DirectoryFingerprint =
  | { kind: 'fresh' | 'cached'; isShop: IsShop; evidence: StoreFingerprint }
  | { kind: 'missing' | 'blocked' | 'cancelled' };

export function createStoreDirectory({
  db,
  fetcher,
  now = Date.now,
}: {
  db: Database;
  fetcher: Fetcher;
  now?: () => number;
}) {
  const store = schema.store;

  async function fingerprint(request: DirectoryRequest): Promise<DirectoryFingerprint> {
    const row = db.orm.select().from(store).where(eq(store.id, request.storeId)).get();
    if (!row) return { kind: 'missing' };
    if (row.trustTier === 'blocked') return { kind: 'blocked' };
    if (request.signal.aborted || now() >= request.deadline) return { kind: 'cancelled' };
    const origin = new URL(request.origin ?? `https://${row.host}`);
    if (
      origin.hostname !== row.host ||
      origin.href !== `${origin.origin}/` ||
      !/^https?:$/.test(origin.protocol)
    )
      throw new RangeError('Expected the stored storefront origin');
    const market = marketSchema.parse(request.market);
    const key = recordKey(origin.origin, row.marketPrefix, market);
    const cached = unexpired(row.fingerprint, now())[key];
    if (cached)
      return {
        kind: 'cached',
        isShop: knownShop(row) ? 'yes' : cached.classification,
        evidence: cached.evidence,
      };
    const evidence = await fingerprintStore(
      {
        origin: origin.origin,
        marketPrefix: row.marketPrefix,
        market,
        ...(row.platformEvidence === directPlatformEvidence(origin.origin)
          ? { platform: row.platform }
          : {}),
      },
      fetcher,
      request,
    );
    if (request.signal.aborted) return { kind: 'cancelled' };
    return db.orm.transaction(
      (tx): DirectoryFingerprint => {
        // A read or trust override can complete while the remote requests are in flight.
        const current = tx.select().from(store).where(eq(store.id, row.id)).get();
        if (!current || current.host !== row.host || current.marketPrefix !== row.marketPrefix)
          return { kind: 'missing' };
        if (current.trustTier === 'blocked') return { kind: 'blocked' };
        const at = now();
        const confirmed = knownShop(current);
        const classification = classify(evidence);
        const isShop = confirmed ? 'yes' : classification;
        const records = unexpired(current.fingerprint, at);
        const reasons = updatePageReasons(current.trustReasons, evidence.storefrontTrust);
        // The local Tranco list as it stands now: an import may have replaced it since.
        const tranco =
          reasons.trustReasons &&
          updateTrancoReason(reasons.trustReasons, trancoReason(tx, current.host));
        tx.update(store)
          .set({
            isShop,
            ...reasons,
            ...(tranco ? { trustReasons: tranco } : {}),
            fingerprintedAt: new Date(at).toISOString(),
            fingerprint: {
              ...records,
              confirmedShop: confirmed,
              [key]: { version: 1, at, classification, evidence },
            },
            ...((current.platform === 'unknown' ||
              fingerprintPlatformEvidence(current.platformEvidence)) &&
            evidence.platform !== 'unknown'
              ? { platform: evidence.platform, platformEvidence: evidence.platformEvidence }
              : {}),
          })
          .where(eq(store.id, current.id))
          .run();
        return { kind: 'fresh', isShop, evidence };
      },
      { behavior: 'immediate' },
    );
  }
  return { fingerprint };
}
