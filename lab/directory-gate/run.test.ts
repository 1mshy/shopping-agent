// The gate harness end to end on a scripted network (no real request): the server's fingerprint,
// in-store search, lookup, sweep check and matcher, through the harness's wire (approved hosts
// only, the request cap, every exchange saved), then a rerun that sends nothing.
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import type { HeaderList, HttpNetwork, TransportResponse } from '../../packages/fetch/src/index.ts';
import { loadRecords, summarise } from './report.ts';
import { checkFreeze, type GateConfig, literal, type Manifest, runGate } from './run.ts';
import type { GoldProduct, SampleFile } from './sample.ts';

const SHOP = 'www.shop-a.example.ca';
const WALLED = 'www.shop-b.example.ca';
const ELSEWHERE = 'www.elsewhere.example.ca';
const NAME = 'Acme Kettle K100';

interface Reply {
  readonly status: number;
  readonly headers?: HeaderList;
  readonly body?: string;
}

const html = (body: string): Reply => ({
  status: 200,
  headers: [['content-type', 'text/html; charset=utf-8']],
  body: `<!doctype html><html><head><title>t</title></head><body>${body}<p>Kitchen equipment and small appliances, shipped across Canada from our own warehouse.</p></body></html>`,
});
const jsonLd = (value: unknown) =>
  `<script type="application/ld+json">${JSON.stringify(value)}</script>`;
const productPage = (name: string, gtin: string) =>
  html(
    jsonLd({
      '@context': 'https://schema.org',
      '@type': 'Product',
      name,
      brand: { '@type': 'Brand', name: 'Acme' },
      gtin13: gtin,
      offers: {
        '@type': 'Offer',
        price: '49.99',
        priceCurrency: 'CAD',
        availability: 'https://schema.org/InStock',
      },
    }) + `<h1>${name}</h1>`,
  );

const replies: Record<string, Reply> = {
  [`https://${SHOP}/robots.txt`]: {
    status: 200,
    headers: [['content-type', 'text/plain']],
    body: 'User-agent: *\nAllow: /',
  },
  [`https://${SHOP}/`]: html(
    jsonLd([
      {
        '@context': 'https://schema.org',
        '@type': 'WebSite',
        potentialAction: {
          '@type': 'SearchAction',
          target: { urlTemplate: `https://${SHOP}/find?q={search_term_string}` },
        },
      },
      { '@context': 'https://schema.org', '@type': 'Product', name: 'Featured kettle' },
    ]),
  ),
  [`https://${SHOP}/find?q=Acme%20Kettle%20K100`]: html(
    `<a href="/p/k100">${NAME}</a> <a href="/p/k100-lid">${NAME} Replacement Lid</a> <a href="/p/k200">Acme Kettle K200</a>`,
  ),
  [`https://${SHOP}/p/k100`]: productPage(NAME, '4006381333931'),
  [`https://${SHOP}/p/k100-lid`]: productPage(`${NAME} Replacement Lid`, '4006381333948'),
  [`https://${WALLED}/robots.txt`]: {
    status: 200,
    headers: [['content-type', 'text/plain']],
    body: 'User-agent: *\nAllow: /',
  },
  [`https://${WALLED}/`]: { status: 302, headers: [['location', `https://${ELSEWHERE}/`]] },
};
// A US storefront with the same search and pages (prices in USD), for products sharing a query.
const SHOP_US = 'www.shop-c.example.com';
for (const [url, reply] of Object.entries(replies)) {
  if (!url.startsWith(`https://${SHOP}/`)) continue;
  replies[url.replace(SHOP, SHOP_US)] = {
    ...reply,
    ...(reply.body !== undefined
      ? { body: reply.body.replaceAll(SHOP, SHOP_US).replaceAll('"CAD"', '"USD"') }
      : {}),
  };
}

function scripted() {
  const lookups: string[] = [];
  const hops: string[] = [];
  const network: HttpNetwork = {
    open() {
      return {
        async lookup(host) {
          lookups.push(host);
          return ['93.184.216.34'];
        },
        async exchange(_address, _port, url): Promise<TransportResponse> {
          hops.push(url);
          const reply = replies[url] ?? { status: 404, headers: [['content-type', 'text/html']] };
          const headers = reply.headers ?? [];
          const body = reply.body;
          return {
            status: reply.status,
            headers,
            location: headers.find(([n]) => n === 'location')?.[1],
            contentLength: null,
            body:
              body === undefined
                ? null
                : (async function* () {
                    yield new TextEncoder().encode(body);
                  })(),
          };
        },
      };
    },
  };
  return { network, lookups, hops };
}

const sample: SampleFile = {
  formatVersion: 1,
  goldSet: 'matcher-v1',
  rule: 'test',
  maxStoresPerProduct: 4,
  storefronts: [
    { host: SHOP, marketPrefix: '', country: 'CA', approvedAs: 'test' },
    { host: WALLED, marketPrefix: '', country: 'CA', approvedAs: 'test' },
  ],
  storefrontsPerCountry: { CA: 2, US: 0, DE: 0 },
  development: { measured: 1, excluded: [] },
  products: [{ id: 'acme-k100', side: 'dev', country: 'CA', stores: [SHOP, WALLED] }],
};
const gold = new Map<string, GoldProduct>([
  [
    'acme-k100',
    {
      id: 'acme-k100',
      country: 'CA',
      identity: { brand: 'Acme', model: 'Kettle K100', mustHave: { colour: 'steel' } },
    },
  ],
]);

let out: string;
beforeEach(() => {
  out = mkdtempSync(join(tmpdir(), 'dasher-gate-'));
});
afterEach(() => {
  rmSync(out, { recursive: true, force: true });
});

function config(network: HttpNetwork, maxRequests: number): GateConfig {
  let t = Date.parse('2026-12-01T09:00:00.000Z');
  return {
    side: 'dev',
    out,
    sample,
    products: ['acme-k100'],
    gold,
    maxRequests,
    concurrency: 1,
    network,
    gapMs: 0,
    now: () => t,
    sleep: async (ms) => {
      t += Math.max(0, ms);
    },
    log: () => {},
  };
}

// The frozen run of 2026-12-01: `mx-master-3s` and `mx-master-3s-de` share the query "Logitech
// MX Master 3S"; the watch service returned the first product's watch for the second, whose
// lookup had already run, so the second product's results were never linked or read.
it('gives each product its own watch, lookup and reads when products share a query', async () => {
  const twin = (id: string, country: 'CA' | 'US', store: string) => ({
    plan: { id, side: 'dev' as const, country, stores: [store] },
    gold: [
      id,
      { id, country, identity: { brand: 'Acme', model: 'Kettle K100', mustHave: {} } },
    ] as const,
  });
  // Two in one market on the same store (the same page URLs), one in another market.
  const twins = [
    twin('k100-ca-a', 'CA', SHOP),
    twin('k100-ca-b', 'CA', SHOP),
    twin('k100-us', 'US', SHOP_US),
  ];
  const net = scripted();
  const summary = await runGate({
    ...config(net.network, 200),
    sample: {
      ...sample,
      storefronts: [
        { host: SHOP, marketPrefix: '', country: 'CA', approvedAs: 'test' },
        { host: SHOP_US, marketPrefix: '', country: 'US', approvedAs: 'test' },
      ],
      products: twins.map((t) => t.plan),
    },
    gold: new Map(twins.map((t) => t.gold)),
    products: twins.map((t) => t.plan.id),
  });
  expect(summary).toMatchObject({ stopped: 'done', productsDone: 3 });
  const records = loadRecords(out);
  for (const { plan } of twins) {
    const pages = records.pages.filter((p) => p.productId === plan.id);
    expect(pages, plan.id).toHaveLength(2);
    for (const page of pages) {
      expect(page.roleAtLookup, `${plan.id} ${page.url}`).not.toBeNull();
      expect(page.check?.kind, `${plan.id} ${page.url}`).toBe('read');
      expect(page.exchanges, `${plan.id} ${page.url}`).toBeGreaterThan(0);
    }
    expect(
      pages.filter((p) => p.exact),
      plan.id,
    ).toHaveLength(1);
  }
  // Still one fingerprint per store in the run: the CA store's home was asked once.
  expect(net.hops.filter((u) => u === `https://${SHOP}/`)).toHaveLength(1);
  const report = summarise(records, null);
  expect(report.verified.counts).toEqual([0, 3, 0, 0, 0]);
  // The work, here and in the two tests below: whole gate runs, a migrated database for each and every
  // page read, judged and saved to disk, on a clock and a network of the test's own, so nothing is
  // waited for. Under a second on a quiet machine; 7.7 s was seen on a starved one, past vitest's 5 s.
}, 120_000);

const wireLines = () =>
  readFileSync(join(out, 'wire.jsonl'), 'utf8')
    .split('\n')
    .filter((l) => l.trim() !== '');

it('searches each store with the server, reads the first two results and judges each page', async () => {
  const net = scripted();
  const summary = await runGate(config(net.network, 100));
  expect(summary.stopped).toBe('done');
  expect(summary.productsDone).toBe(1);

  const records = loadRecords(out);
  expect(records.products).toMatchObject([{ productId: 'acme-k100', query: NAME }]);
  const shop = records.stores.find((s) => s.host === SHOP);
  expect(shop).toMatchObject({
    gate: 'searched',
    search: { state: 'answered', route: 'search_action' },
  });
  expect(shop?.search.candidates.map((c) => new URL(c.url).pathname)).toEqual([
    '/p/k100',
    '/p/k100-lid',
    '/p/k200',
  ]);
  expect(shop?.search.taken).toHaveLength(2);
  // The redirect to a host that is not approved was refused before any lookup of it.
  expect(net.lookups).not.toContain(ELSEWHERE);
  expect(readFileSync(join(out, 'refused.jsonl'), 'utf8')).toContain(ELSEWHERE);
  const walled = records.stores.find((s) => s.host === WALLED);
  expect(walled).toMatchObject({
    gate: 'fingerprint_incomplete',
    search: { state: 'failed', taken: [] },
  });
  // The step's fetcher answers are recorded with their outcome: here the home's refused redirect.
  expect(walled?.fetches[0]).toMatchObject({
    url: `https://${WALLED}/`,
    outcome: { kind: 'network_error' },
  });
  expect(shop?.fetches.some((f) => f.url.endsWith('/find?q=Acme%20Kettle%20K100'))).toBe(true);

  const pages = [...records.pages].sort((a, b) => a.position - b.position);
  expect(pages).toHaveLength(2);
  expect(pages[0]).toMatchObject({
    position: 0,
    check: { kind: 'read' },
    facts: { title: NAME, brand: 'Acme', gtin: '4006381333931' },
    verdict: { relation: 'exact' },
    exact: true,
  });
  expect(pages[1]).toMatchObject({ position: 1, check: { kind: 'read' }, exact: false });
  expect(pages[1]?.verdict?.relation).not.toBe('exact');
  // The lookup judged the search results first; the second was a candidate, read anyway.
  expect(pages[0]?.roleAtLookup).toBe('tracked');
  expect(pages[1]?.roleAtLookup).toBe('candidate');

  // Every exchange was logged and saved; nothing beyond the two first results was read.
  expect(wireLines()).toHaveLength(net.hops.length);
  expect(net.hops.some((u) => u.endsWith('/p/k200'))).toBe(false);
  expect(readdirSync(join(out, 'wire')).filter((f) => f.endsWith('.json'))).toHaveLength(
    net.hops.length,
  );

  const report = summarise(records, null);
  expect(report.verified).toMatchObject({ n: 1, counts: [0, 1, 0, 0, 0], mean: 1, median: 1 });
  expect(report.exactPredictions).toBe(1);

  // A rerun sends nothing: every step has its record.
  const before = net.hops.length;
  const again = await runGate(config(net.network, 100));
  expect(again.stopped).toBe('done');
  expect(net.hops.length).toBe(before);
}, 120_000);

it('stops at the request cap, records nothing it cut short, and resumes from there', async () => {
  const net = scripted();
  const summary = await runGate(config(net.network, 4));
  expect(summary.stopped).toBe('cap');
  expect(net.hops.length).toBeLessThanOrEqual(4);
  expect(wireLines()).toHaveLength(net.hops.length);
  const dir = join(out, 'records', 'acme-k100');
  expect(readdirSync(dir).filter((f) => f.startsWith('store-'))).toEqual([]);

  const resumed = await runGate(config(net.network, 100));
  expect(resumed.stopped).toBe('done');
  expect(existsSync(join(dir, `store-0-${SHOP}.json`))).toBe(true);
  const records = loadRecords(out);
  expect(records.pages.filter((p) => p.exact)).toHaveLength(1);
  // The total over both runs is the directory's count, held to the cap given each time.
  expect(wireLines()).toHaveLength(net.hops.length);
}, 120_000);

it('refuses to resume a directory frozen under another commit or sample', () => {
  const manifest: Manifest = {
    formatVersion: 1,
    side: 'dev',
    gitHead: 'a',
    sampleSha256: 's',
    createdAt: '2026-12-01T00:00:00.000Z',
    invocations: [],
  };
  expect(checkFreeze(null, { side: 'dev', gitHead: 'a', sampleSha256: 's' })).toBeNull();
  expect(checkFreeze(manifest, { side: 'dev', gitHead: 'a', sampleSha256: 's' })).toBeNull();
  expect(checkFreeze(manifest, { side: 'dev', gitHead: 'b', sampleSha256: 's' })).toMatch(/commit/);
  expect(checkFreeze(manifest, { side: 'dev', gitHead: 'a', sampleSha256: 't' })).toMatch(/sample/);
  expect(checkFreeze(manifest, { side: 'held_out', gitHead: 'a', sampleSha256: 's' })).toMatch(
    /dev run/,
  );
});

it('writes SQL literals for the parameterless exec', () => {
  expect(literal(null)).toBe('NULL');
  expect(literal(3)).toBe('3');
  expect(literal("it's")).toBe("'it''s'");
  expect(literal({ a: "b'c" }, true)).toBe(`'{"a":"b''c"}'`);
});
