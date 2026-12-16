// Fix round 1 of P2-6a2, finding 4: each outcome the directory's fingerprint can return is mapped
// on purpose to what the store's search came to. Skipped (nothing asked of the shop): the store
// row is missing, or blocked, or the fingerprint settled on not a shop. Failed: the run was cut
// before or during the fingerprint, or a probe errored (walled when a probe met a wall).
import { schema } from '@agentic-dasher/db';
import { FINGERPRINT_MAX_REQUESTS } from '@agentic-dasher/sources';
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, it } from 'vitest';
import { createDirectorySearch } from '../../src/search/index.ts';
import { insertStore, noNetwork, TempDb } from '../sweep/harness.ts';
import { CA } from './harness.ts';

const HOST = 'fp.example.ca';
const NOW = Date.parse('2026-12-08T10:00:00.000Z');

describe("the directory search's report for each fingerprint outcome", () => {
  let tmp: TempDb;
  afterEach(() => tmp.dispose());

  function store(options: { trustTier?: 'known' | 'blocked' } = {}): number {
    return insertStore(tmp.db, { host: HOST, ...options });
  }

  /** A cached fingerprint record for the store, as the directory keeps one. */
  function cache(
    storeId: number,
    classification: 'yes' | 'no' | 'unknown',
    probes: { probe: string; outcome: string; reason?: string }[],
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
            },
          },
        },
      })
      .where(eq(schema.store.id, storeId))
      .run();
  }

  async function report(storeId: number, signal = new AbortController().signal) {
    const search = createDirectorySearch({ db: tmp.db, now: () => NOW });
    return search.search(
      { storeId, host: HOST, marketPrefix: '' },
      'widget',
      CA,
      signal,
      NOW + 40_000,
      noNetwork,
    );
  }

  it('missing store row: skipped', async () => {
    tmp = new TempDb();
    expect(await report(9_999)).toEqual({ state: 'skipped' });
  });

  it('blocked store: skipped', async () => {
    tmp = new TempDb();
    expect(await report(store({ trustTier: 'blocked' }))).toEqual({ state: 'skipped' });
  });

  it('cut before the fingerprint: failed', async () => {
    tmp = new TempDb();
    const aborted = new AbortController();
    aborted.abort();
    expect(await report(store(), aborted.signal)).toEqual({ state: 'failed', walled: false });
  });

  it('settled on not a shop: skipped', async () => {
    tmp = new TempDb();
    const id = store();
    cache(id, 'no', [
      { probe: 'home', outcome: 'ok' },
      { probe: 'platform', outcome: 'not_found' },
      { probe: 'sitemap', outcome: 'refused_by_policy', reason: 'robots' },
    ]);
    expect(await report(id)).toEqual({ state: 'skipped' });
  });

  it('unknown with every probe answered: skipped', async () => {
    tmp = new TempDb();
    const id = store();
    cache(id, 'unknown', [
      { probe: 'home', outcome: 'ok' },
      { probe: 'platform', outcome: 'ok' },
    ]);
    expect(await report(id)).toEqual({ state: 'skipped' });
  });

  it('a probe that errored: failed', async () => {
    tmp = new TempDb();
    const id = store();
    cache(id, 'unknown', [
      { probe: 'home', outcome: 'server_error' },
      { probe: 'platform', outcome: 'not_found' },
    ]);
    expect(await report(id)).toEqual({ state: 'failed', walled: false });
  });

  it('a probe that met a wall: failed and walled', async () => {
    tmp = new TempDb();
    const id = store();
    cache(id, 'unknown', [{ probe: 'home', outcome: 'wall' }]);
    expect(await report(id)).toEqual({ state: 'failed', walled: true });
  });
});
