// Which rows of a batch a search sends to its judge, and in what order: asked of the search itself.
// The server's own search service runs on the batch's rows (a scripted web answer names one page a
// row, and each page reads as its row), with a judge that only notes what it is asked. So the
// pipeline's selection and order are used and nowhere repeated here: a change of either needs no
// edit in this folder. No network, no model, a temporary database.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import type { WebSearch } from '@agentic-dasher/sources';
import { createSearchService } from '../../../apps/server/src/search/index.ts';
import type { JudgeRequest, SearchServiceDeps } from '../../../apps/server/src/search/types.ts';
import {
  ensureDefaultProfile,
  migrate,
  openDatabase,
  schema,
} from '../../../packages/db/src/index.ts';
import { type Ask, judgeListing, type Listing, storedIntentOf } from './rows.ts';

export interface SentRow {
  readonly id: string;
  readonly listing: Listing;
}
/** The ids of the rows a search sends its judge, in its order; `rows` are given in read order. */
export type Select = (ask: Ask, rows: readonly SentRow[]) => Promise<readonly string[]>;

export interface Selection {
  readonly select: Select;
  close(): Promise<void>;
}

const ENGINE = 'searxng:duckduckgo';

/** One engine that answers every query with these pages, in this order. */
const webOf = (pages: () => readonly string[]): WebSearch => ({
  search: async (query, market) => ({
    status: 'answered',
    reason: null,
    query,
    market: { country: market.country, language: market.language },
    hits: pages().map((url) => ({
      url,
      title: 'A page',
      snippet: '',
      engine: ENGINE,
      provider: 'searxng',
    })),
    provider: 'searxng',
    fromCache: null,
    providers: [{ provider: 'searxng', status: 'answered', reason: null }],
    engines: [
      {
        engine: ENGINE,
        provider: 'searxng',
        status: 'answered',
        reason: null,
        hits: pages().length,
        backoffUntil: null,
      },
    ],
  }),
});

const readAs = (
  listing: Listing,
): Awaited<ReturnType<NonNullable<SearchServiceDeps['readListing']>>> => {
  const candidates = [{ method: 'platform_json', confidence: 0.9, value: '100.00' }] as const;
  return {
    kind: 'read',
    methods: [],
    candidates,
    read: {
      method: 'platform_json',
      rung: 'api',
      title: listing.title,
      identifiers: {
        brand: listing.brand,
        mpn: listing.mpn,
        gtin: listing.gtin,
        sku: null,
        externalId: null,
      },
      variant: listing.variant,
      condition: 'new',
      currency: 'CAD',
      sticker: 10_000,
      referenceClaimed: null,
      coupon: null,
      memberPrice: null,
      shipping: null,
      shippingStatus: 'unknown',
      taxIncluded: null,
      unitPrice: null,
      unit: null,
      availability: 'in',
      candidates,
    },
  };
};

export function openSelection(): Selection {
  const dir = mkdtempSync(join(tmpdir(), 'dasher-judge-select-'));
  const db = openDatabase(join(dir, 'select.db'));
  migrate(db);
  ensureDefaultProfile(db);
  let pages = new Map<string, SentRow>();
  let read: string[] = [];
  let asked: JudgeRequest | null = null;
  const service = createSearchService({
    db,
    now: Date.now,
    market: () => ({ country: 'CA', currency: 'CAD', language: 'en' }),
    fetcher: {
      get: async () => {
        throw new Error('nothing is fetched here');
      },
    },
    webSearch: webOf(() => [...pages.keys()]),
    readListing: async ({ url }) => {
      const row = pages.get(url);
      if (row === undefined) throw new Error('a page of no row');
      read.push(row.id);
      return readAs(row.listing);
    },
    endpointReaders: [],
    models: {
      judge: async (request) => {
        asked = request;
        return null;
      },
    },
  });
  let n = 0;
  return {
    async select(ask, rows) {
      n += 1;
      pages = new Map(rows.map((r, i) => [`https://shop-${n}-${i}.example.ca/products/p`, r]));
      read = [];
      asked = null;
      const intent = storedIntentOf(ask);
      const started = service.start({ input: ask.name, intent, origin: 'user' });
      if (!started.ok) throw new Error(`the search for ${ask.name} did not start: ${started.code}`);
      await service.settled(started.searchRunId);
      if (
        !isDeepStrictEqual(
          read,
          rows.map((r) => r.id),
        )
      ) {
        throw new Error(`${ask.name}: the search did not read the rows in the order given`);
      }
      const urls = new Map(
        db.orm
          .select()
          .from(schema.listing)
          .all()
          .map((l) => [l.id, l.urlCanonical]),
      );
      return ((asked as JudgeRequest | null)?.listings ?? []).map((sent) => {
        const row = pages.get(urls.get(sent.listingId) ?? '');
        if (row === undefined) throw new Error(`${ask.name}: a listing of no row was sent`);
        if (!isDeepStrictEqual(sent, judgeListing(row.listing, sent.listingId))) {
          throw new Error(`${row.id}: the search sends it with other fields`);
        }
        return row.id;
      });
    },
    async close() {
      await service.stop();
      db.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}
