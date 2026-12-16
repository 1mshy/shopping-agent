// Fix rounds 1 and 2 of P2-6a2 (finding 4, ruling M3): what one shop's own search came to, mapped
// on purpose from each outcome of the directory's fingerprint, where `attempted` is about requests
// made in this run. A fresh fingerprint asks the shop now: a settled non-shop answered (attempted,
// completed: it is not a shop), an unsettled one failed (walled for a wall). A cached fingerprint
// asks nothing: a cached shop goes on to its search routes (attempted by what they ask), a cached
// non-shop is skipped whatever its old probes say. Nothing asked is skipped: a missing or blocked
// store, a run cut before anything was asked. Each case counts the requests it made.
import { schema } from '@agentic-dasher/db';
import type { Fetcher, FetcherRequest, FetcherResult } from '@agentic-dasher/fetch';
import { FINGERPRINT_MAX_REQUESTS } from '@agentic-dasher/sources';
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, it } from 'vitest';
import { createDirectorySearch } from '../../src/search/index.ts';
import { insertStore, TempDb } from '../sweep/harness.ts';
import { CA } from './harness.ts';

const HOST = 'fp.example.ca';
const NOW = Date.parse('2026-12-08T10:00:00.000Z');

type Outcome = FetcherResult['outcome'];

/** A fetcher that answers each URL by `answer` and counts what it was asked. */
function counting(answer: (url: string, rung: FetcherRequest['rung']) => Outcome) {
  const calls: string[] = [];
  const fetcher: Fetcher = {
    get: async (request) => {
      calls.push(request.url);
      const outcome = answer(request.url, request.rung);
      return {
        outcome,
        response:
          outcome.kind === 'not_found'
            ? {
                status: 404,
                finalUrl: request.url,
                headers: { 'content-type': 'text/html' },
                setCookies: [],
                contentType: 'text/html',
                body: new Uint8Array(),
                text: '',
              }
            : null,
        robots: null,
        closedUntil: null,
      };
    },
  };
  return { fetcher, calls };
}
const notFound = (_: string, rung: FetcherRequest['rung']): Outcome => ({
  kind: 'not_found',
  rung,
});

describe("the directory search's report for each fingerprint outcome", () => {
  let tmp: TempDb;
  afterEach(() => tmp.dispose());

  /** A store the directory does not yet know as a shop (no fingerprint, `is_shop` unknown). */
  function store(options: { trustTier?: 'known' | 'blocked' } = {}): number {
    const id = insertStore(tmp.db, { host: HOST, platform: 'unknown', ...options });
    tmp.db.orm.update(schema.store).set({ isShop: 'unknown' }).where(eq(schema.store.id, id)).run();
    return id;
  }

  /** A cached fingerprint record for the store, as the directory keeps one. */
  function cache(
    storeId: number,
    classification: 'yes' | 'no' | 'unknown',
    probes: { probe: string; outcome: string; reason?: string }[],
    evidence: Record<string, unknown> = {},
  ): void {
    const key = JSON.stringify([`https://${HOST}`, '', CA.country, CA.currency, CA.language]);
    tmp.db.orm
      .update(schema.store)
      .set({
        isShop: 'unknown',
        fingerprint: {
          [key]: {
            version: 1,
            at: NOW - 1_000,
            classification,
            evidence: {
              market: CA,
              platform: 'unknown',
              platformEvidence: null,
              magentoGeneration: null,
              predictiveSearch: null,
              productMarkup: null,
              storefrontTrust: null,
              productSitemap: null,
              llmsTxt: null,
              ucpCatalogEndpoint: null,
              searchAction: null,
              openSearchTemplate: null,
              wireRequests: Math.min(probes.length, FINGERPRINT_MAX_REQUESTS),
              probes,
              ...evidence,
            },
          },
        },
      })
      .where(eq(schema.store.id, storeId))
      .run();
  }

  async function report(
    storeId: number,
    answer: (url: string, rung: FetcherRequest['rung']) => Outcome = notFound,
    signal = new AbortController().signal,
  ) {
    const { fetcher, calls } = counting(answer);
    const search = createDirectorySearch({ db: tmp.db, now: () => NOW });
    const out = await search.search(
      { storeId, host: HOST, marketPrefix: '' },
      'widget',
      CA,
      signal,
      NOW + 40_000,
      fetcher,
    );
    return { out, requests: calls.length };
  }

  it('missing store row: skipped, nothing asked', async () => {
    tmp = new TempDb();
    expect(await report(9_999)).toEqual({ out: { state: 'skipped', requests: 0 }, requests: 0 });
  });

  it('blocked store: skipped, nothing asked', async () => {
    tmp = new TempDb();
    const { out, requests } = await report(store({ trustTier: 'blocked' }));
    expect(out.state).toBe('skipped');
    expect(requests).toBe(0);
  });

  it('cut before anything was asked: skipped', async () => {
    tmp = new TempDb();
    const aborted = new AbortController();
    aborted.abort();
    const { out, requests } = await report(store(), notFound, aborted.signal);
    expect(out.state).toBe('skipped');
    expect(requests).toBe(0);
  });

  it('cut while the fingerprint was asking: failed', async () => {
    tmp = new TempDb();
    const cut = new AbortController();
    const { out, requests } = await report(
      store(),
      (_, rung) => {
        cut.abort();
        return { kind: 'network_error', rung, code: 'ABORT_ERR' };
      },
      cut.signal,
    );
    expect(requests).toBeGreaterThan(0);
    expect(out).toMatchObject({ state: 'failed', walled: false });
  });

  it('a fresh fingerprint of a non-shop, every probe settled: answered with nothing (attempted, completed)', async () => {
    tmp = new TempDb();
    const { out, requests } = await report(store());
    expect(requests).toBeGreaterThan(0);
    expect(out).toEqual({ state: 'answered', urls: [], requests });
  });

  it('a fresh fingerprint whose probe was refused for its size or by robots.txt is settled', async () => {
    for (const reason of ['body_size', 'robots'] as const) {
      tmp = new TempDb();
      const { out } = await report(store(), (url, rung) =>
        url.includes('sitemap')
          ? { kind: 'refused_by_policy', rung, reason }
          : { kind: 'not_found', rung },
      );
      expect(out, reason).toMatchObject({ state: 'answered', urls: [] });
      tmp.dispose();
    }
    tmp = new TempDb();
  });

  it('a fresh fingerprint with a probe that errored: failed', async () => {
    tmp = new TempDb();
    const { out, requests } = await report(store(), (_, rung) => ({ kind: 'server_error', rung }));
    expect(requests).toBeGreaterThan(0);
    expect(out).toMatchObject({ state: 'failed', walled: false });
  });

  it('a fresh fingerprint with a probe that met a wall: failed and walled', async () => {
    tmp = new TempDb();
    const { out } = await report(store(), (_, rung) => ({
      kind: 'wall',
      rung,
      vendor: 'cloudflare',
      mode: 'challenge',
    }));
    expect(out).toMatchObject({ state: 'failed', walled: true });
  });

  it('a cached non-shop is skipped whatever its old probes say, and never walled', async () => {
    for (const probes of [
      [{ probe: 'home', outcome: 'wall' }],
      [{ probe: 'home', outcome: 'server_error' }],
      [
        { probe: 'home', outcome: 'ok' },
        { probe: 'platform', outcome: 'not_found' },
      ],
    ]) {
      tmp = new TempDb();
      const id = store();
      cache(id, 'unknown', probes);
      expect(await report(id)).toEqual({ out: { state: 'skipped', requests: 0 }, requests: 0 });
      tmp.dispose();
    }
    tmp = new TempDb();
  });

  it('a cached shop with no route to search: skipped, nothing asked', async () => {
    tmp = new TempDb();
    const id = store();
    cache(id, 'yes', [{ probe: 'home', outcome: 'ok' }], { productMarkup: true });
    expect(await report(id)).toEqual({ out: { state: 'skipped', requests: 0 }, requests: 0 });
  });

  it('a cached shop whose own search route was asked: attempted by what it asked', async () => {
    tmp = new TempDb();
    const id = store();
    cache(id, 'yes', [{ probe: 'home', outcome: 'ok' }], {
      platform: 'shopify',
      platformEvidence: 'home_markup',
      predictiveSearch: true,
    });
    const { out, requests } = await report(id);
    expect(requests).toBeGreaterThan(0);
    // The route answered 404 (no such search here): the shop answered, with nothing.
    expect(out).toEqual({ state: 'answered', urls: [], requests });
    tmp.dispose();
    tmp = new TempDb();
    const walled = store();
    cache(walled, 'yes', [{ probe: 'home', outcome: 'ok' }], {
      platform: 'shopify',
      platformEvidence: 'home_markup',
      predictiveSearch: true,
    });
    const back = await report(walled, (_, rung) => ({
      kind: 'wall',
      rung,
      vendor: 'cloudflare',
      mode: 'challenge',
    }));
    expect(back.out).toMatchObject({ state: 'failed', walled: true });
  });
});
