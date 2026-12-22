// Point 4 of P2-6a2: web hits go through the regional storefront rewrite and then the candidate
// filter (S§5.3): product-shaped URLs, at most 2 per host, at most 25 hosts, the user's country
// first, every dropped hit in the coverage record by reason. The watch lookup uses the same filter.
import { afterEach, describe, expect, it } from 'vitest';
import { createWatchService } from '../../src/watches/index.ts';
import { Clock, PROFILE, CA as SWEEP_CA, TempDb } from '../sweep/harness.ts';
import { hits, World } from './harness.ts';

const ENGINE = 'searxng:duckduckgo';

describe('the candidate filter in the pipeline (S§5.3, S§5.6 step 3)', () => {
  let w: World;
  afterEach(() => w.dispose());

  async function search(urls: string[]) {
    w = new World();
    w.webAnswers.set('Widget Pro', { outcome: { hits: hits(ENGINE, ...urls) } });
    const svc = w.build();
    const started = svc.start({ input: 'Widget Pro', origin: 'user' });
    if (!started.ok) throw new Error('not started');
    await w.finish(started.searchRunId);
    const coverage = w.run(started.searchRunId)?.coverage as {
      sources: { kind: string; engine?: string; droppedHits?: Record<string, number> }[];
    };
    return coverage.sources.find(
      (s) => s.kind === 'web_search' && s.engine === 'searxng-duckduckgo',
    );
  }

  it('moves a store link onto the user storefront before the filter (S§2.3)', async () => {
    await search(['https://www.amazon.com/dp/B0ABCDEF12/ref=sr_1_1']);
    expect(w.readCalls).toEqual(['https://www.amazon.ca/dp/B0ABCDEF12']);
  });

  it('reads product-shaped links only, at most two per host, and counts every drop by reason', async () => {
    const engine = await search([
      'https://three.example.ca/products/widget-pro-a',
      'https://three.example.ca/products/widget-pro-b',
      'https://three.example.ca/products/widget-pro-c',
      'https://shop.example.com/about-us',
      'https://three.example.ca/products/widget-pro-a',
      'not a link',
    ]);
    expect([...w.readCalls].sort()).toEqual([
      'https://three.example.ca/products/widget-pro-a',
      'https://three.example.ca/products/widget-pro-b',
    ]);
    expect(engine?.droppedHits).toEqual({
      not_a_link: 1,
      duplicate: 1,
      denied_host: 0,
      not_a_product_page: 1,
      per_host_cap: 1,
      host_cap: 0,
    });
  });

  it('reads at most 25 hosts, the user country first', async () => {
    const foreign = Array.from(
      { length: 20 },
      (_, i) => `https://shop${i}.example.co.uk/products/widget-pro`,
    );
    const local = Array.from(
      { length: 10 },
      (_, i) => `https://local${i}.example.ca/products/widget-pro`,
    );
    const engine = await search([...foreign, ...local]);
    expect(w.readCalls).toHaveLength(25);
    for (const url of local) expect(w.readCalls).toContain(url);
    expect(engine?.droppedHits?.host_cap).toBe(5);
  });
});

// Fix round 1 (ruling 6): the move of the watch lookup's caps onto `pickCandidates` is withdrawn.
// Its results are a shop's own search results and a gone listing's redirect targets, not web hits:
// they keep the lookup's own caps (2 per host, 25 hosts, in the order the source gave them).
describe('the watch lookup keeps its own caps (pickCandidates is for web hits only)', () => {
  it("keeps a shop's short product URLs and two links per host, in the source's order", async () => {
    const tmp = new TempDb();
    const clock = new Clock();
    const candidate = (url: string) => ({
      url,
      storeHost: new URL(url).hostname,
      marketPrefix: '',
      title: 'Acme ZX100',
      brand: 'Acme',
      mpn: 'ZX100',
      sku: null,
      gtin: null,
      variant: {},
    });
    const service = createWatchService({
      db: tmp.db,
      now: clock.now,
      market: () => SWEEP_CA,
      discover: async () => [
        candidate('https://one.example.ca/products/acme-zx100'),
        candidate('https://one.example.ca/products/acme-zx100-black'),
        candidate('https://one.example.ca/products/acme-zx100-white'),
        // A Magento product URL and a BigCommerce one: no product segment, kept all the same.
        candidate('https://magento.example.ca/acme-zx100.html'),
        candidate('https://bigc.example.ca/acme-zx100/'),
      ],
    });
    try {
      const { watch } = service.create(PROFILE, { input: 'Acme ZX100' });
      await service.runLookup(watch.id);
      const urls = service
        .get(PROFILE, watch.id)
        .listings.map((l) => l.url)
        .sort();
      expect(urls).toEqual([
        'https://bigc.example.ca/acme-zx100/',
        'https://magento.example.ca/acme-zx100.html',
        'https://one.example.ca/products/acme-zx100',
        'https://one.example.ca/products/acme-zx100-black',
      ]);
    } finally {
      tmp.dispose();
    }
  });
});
