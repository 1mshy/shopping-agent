import { schema } from '@agentic-dasher/db';
import {
  CookieJars,
  classifyResponse,
  createFetcher,
  memoryPacingStore,
  memoryPlaybookStore,
} from '@agentic-dasher/fetch';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { type PageReply, scriptedNetwork } from '../../../../packages/fetch/test/page/net.ts';
import { createStoreDirectory } from '../../src/directory/triage.ts';
import { checkListing } from '../../src/sweep/index.ts';
import {
  CA,
  Clock,
  depsOf,
  follow,
  insertListing,
  insertStore,
  insertWatch,
  MIN,
  readOf,
  TempDb,
} from '../sweep/harness.ts';

let tmp: TempDb;
beforeEach(() => {
  tmp = new TempDb();
});
afterEach(() => tmp.dispose());
const origin = 'https://shop.example';
const home = `${origin}/`;
const body = (content: string): PageReply => ({
  status: 200,
  headers: [['content-type', 'text/html']],
  body: [
    `<html><body>${content}<p>Welcome to our local community centre. Please browse our meeting schedule and calendar of activities.</p></body></html>`,
  ],
});

function setup(host = 'shop.example', robots: 'ignore' | 'respect' = 'ignore') {
  const clock = new Clock();
  const storeId = insertStore(tmp.db, {
    host,
    platform: 'unknown',
    trustTier: 'caution',
  });
  tmp.db.orm
    .update(schema.store)
    .set({ isShop: 'unknown', trustReasons: ['operator'] })
    .run();
  const base = `https://${host}/`;
  const replies: Record<string, PageReply> = {
    [base]: body(''),
    [`${base}search/suggest.json?q=a&resources%5Btype%5D=product&resources%5Blimit%5D=1`]: {
      status: 404,
    },
    [`${base}.well-known/ucp`]: { status: 404 },
    [`${base}sitemap.xml`]: { status: 404 },
    [`${base}llms.txt`]: { status: 404 },
  };
  const net = scriptedNetwork({ dns: { [host]: ['93.184.216.34'] }, replies });
  const fetcher = createFetcher({
    network: net.network,
    classify: classifyResponse,
    jars: new CookieJars(),
    pacing: memoryPacingStore(),
    playbook: memoryPlaybookStore(),
    robotsMode: () => robots,
    now: clock.now,
    random: () => 0.5,
    sleep: async (ms) => clock.advance(ms),
  });
  const directory = () => createStoreDirectory({ db: tmp.db, fetcher, now: clock.now });
  const request = () => ({
    storeId,
    market: CA,
    deadline: clock.now() + 100_000,
    signal: new AbortController().signal,
  });
  const row = () => tmp.db.orm.select().from(schema.store).get();
  return { clock, storeId, replies, net, directory, request, row, fetcher, base };
}

/** The list a Tranco import leaves behind, written directly so no import refreshes the store. */
function trancoList(listId: string, listDate: string, domains: readonly string[]) {
  tmp.db.exec('delete from tranco_rank; delete from tranco_list');
  if (!domains.length) return;
  tmp.db.orm
    .insert(schema.trancoList)
    .values({
      id: 1,
      listId,
      listDate,
      rowCount: domains.length,
      importedAt: '2026-11-29T00:00:00.000Z',
    })
    .run();
  tmp.db.orm
    .insert(schema.trancoRank)
    .values(domains.map((domain, i) => ({ domain, rank: i + 1 })))
    .run();
}

it('reads a storefront once and keeps its typed market evidence through a database restart and other markets', async () => {
  const h = setup();
  h.replies[home] = body('<div itemscope itemtype="https://schema.org/Product">Kettle</div>');
  const run = () => h.directory().fingerprint(h.request());
  const first = await run();
  expect(first).toMatchObject({
    kind: 'fresh',
    isShop: 'yes',
    evidence: { market: CA, productMarkup: true, productSitemap: false, wireRequests: 5 },
  });
  expect(h.net.hops).toHaveLength(5);
  expect(h.row()).toMatchObject({
    host: 'shop.example',
    source: 'pasted',
    trustTier: 'caution',
    trustReasons: ['operator'],
    isShop: 'yes',
    fingerprintedAt: h.clock.iso(),
  });
  tmp.db.close();
  tmp.db = TempDb.open(tmp.file);
  expect(await run()).toEqual({ ...first, kind: 'cached' });
  expect(h.net.hops).toHaveLength(5);
  const french = { ...CA, language: 'fr-CA' };
  expect(await h.directory().fingerprint({ ...h.request(), market: french })).toMatchObject({
    kind: 'fresh',
    evidence: { market: french },
  });
  expect(h.net.hops).toHaveLength(10);
  expect(await run()).toEqual({ ...first, kind: 'cached' });
  expect(h.net.hops).toHaveLength(10);
  h.clock.advance(30 * 24 * 60 * MIN);
  expect(await run()).toMatchObject({ kind: 'fresh', isShop: 'yes' });
  expect(h.net.hops).toHaveLength(15);
});

it('records absent shop evidence only after inspecting the home, platform endpoint and sitemap', async () => {
  const h = setup();
  expect(await h.directory().fingerprint(h.request())).toMatchObject({
    kind: 'fresh',
    isShop: 'no',
    evidence: { productMarkup: false, productSitemap: false, platform: 'unknown', wireRequests: 5 },
  });
  expect(h.row()?.isShop).toBe('no');
});

it('keeps a refused probe unknown and retries after the short expiry', async () => {
  const h = setup();
  h.replies[home] = { status: 429 };
  const first = await h.directory().fingerprint(h.request());
  expect(first).toMatchObject({
    kind: 'fresh',
    isShop: 'unknown',
    evidence: {
      productMarkup: null,
      productSitemap: null,
      probes: [{ probe: 'home', outcome: 'rate_limited' }],
      wireRequests: 1,
    },
  });
  expect(await h.directory().fingerprint(h.request())).toEqual({ ...first, kind: 'cached' });
  expect(h.net.hops).toHaveLength(1);
  h.clock.advance(24 * 60 * MIN);
  h.replies[home] = body('');
  expect(await h.directory().fingerprint(h.request())).toMatchObject({
    kind: 'fresh',
    isShop: 'no',
    evidence: { wireRequests: 5 },
  });
  expect(h.net.hops).toHaveLength(6);
});

// A robots refusal of one probe's path (the platform probe, as on alternate.de and cdw.ca,
// 2026-12-02) leaves the store searchable when another probe shows a shop, and otherwise leaves it
// unknown. A record whose only unanswered probes are refused for their own path lasts
// FINGERPRINT_REFUSED_TTL (24 h): asking again sooner gets the same refusal, and the 30-day
// lifetime would hide a change of the robots setting for too long.
it('takes shop evidence from the probes after a robots-refused one, and asks a store it leaves unknown again a day later', async () => {
  const h = setup('shop.example', 'respect');
  h.replies[`${home}robots.txt`] = {
    status: 200,
    headers: [['content-type', 'text/plain']],
    body: ['User-agent: *\nDisallow: *.json\n'],
  };
  h.replies[`${home}sitemap.xml`] = {
    status: 200,
    headers: [['content-type', 'application/xml']],
    body: ['<urlset><url><loc>https://shop.example/products/kettle</loc></url></urlset>'],
  };
  expect(await h.directory().fingerprint(h.request())).toMatchObject({
    kind: 'fresh',
    isShop: 'yes',
    evidence: {
      productSitemap: true,
      probes: [
        { probe: 'home', outcome: 'ok' },
        { probe: 'platform', outcome: 'refused_by_policy', reason: 'robots' },
        { probe: 'ucp', outcome: 'not_found' },
        { probe: 'sitemap', outcome: 'ok' },
        { probe: 'llms', outcome: 'not_found' },
      ],
    },
  });

  const other = setup('other.example', 'respect');
  other.replies['https://other.example/robots.txt'] = {
    status: 200,
    headers: [['content-type', 'text/plain']],
    body: ['User-agent: *\nDisallow: *.json\n'],
  };
  const first = await other.directory().fingerprint({
    ...other.request(),
    storeId: other.storeId,
  });
  expect(first).toMatchObject({ kind: 'fresh', isShop: 'unknown' });
  const hops = other.net.hops.length;
  other.clock.advance(16 * MIN);
  expect(await other.directory().fingerprint(other.request())).toMatchObject({ kind: 'cached' });
  expect(other.net.hops.length).toBe(hops);
  other.clock.advance(24 * 60 * MIN - 16 * MIN);
  expect(await other.directory().fingerprint(other.request())).toMatchObject({ kind: 'fresh' });
  expect(other.net.hops.length).toBeGreaterThan(hops);
});

// The review of PR 58: Shopify's default robots.txt disallows `/search`, so under `respect` the
// platform probe of a Shopify store is always refused. Its record must not expire every 15 minutes.
it('keeps a shop whose only refusal is robots for a day, not 15 minutes, and not 30 days', async () => {
  const h = setup('shop.example', 'respect');
  h.replies[`${home}robots.txt`] = {
    status: 200,
    headers: [['content-type', 'text/plain']],
    body: ['User-agent: *\nDisallow: /search\n'],
  };
  h.replies[home] = body('<meta name="generator" content="Shopify">');
  expect(await h.directory().fingerprint(h.request())).toMatchObject({
    kind: 'fresh',
    isShop: 'yes',
    evidence: {
      platform: 'shopify',
      probes: expect.arrayContaining([
        { probe: 'platform', outcome: 'refused_by_policy', reason: 'robots' },
      ]),
    },
  });
  const hops = h.net.hops.length;
  h.clock.advance(16 * MIN);
  expect(await h.directory().fingerprint(h.request())).toMatchObject({ kind: 'cached' });
  h.clock.advance(23 * 60 * MIN);
  expect(await h.directory().fingerprint(h.request())).toMatchObject({ kind: 'cached' });
  expect(h.net.hops.length).toBe(hops);
  h.clock.advance(45 * MIN);
  expect(await h.directory().fingerprint(h.request())).toMatchObject({ kind: 'fresh' });
  expect(h.net.hops.length).toBeGreaterThan(hops);
});

it('still asks a store again after 15 minutes when a probe was rate limited', async () => {
  const h = setup();
  h.replies[`${home}sitemap.xml`] = { status: 429 };
  h.replies[home] = body('<meta name="generator" content="Shopify">');
  expect(await h.directory().fingerprint(h.request())).toMatchObject({ kind: 'fresh' });
  h.clock.advance(16 * MIN);
  expect(await h.directory().fingerprint(h.request())).toMatchObject({ kind: 'fresh' });
});

it.each(['home', 'sitemap'])('keeps an unreadable %s document unknown', async (doc) => {
  const h = setup();
  h.replies[doc === 'home' ? home : `${home}sitemap.xml`] = {
    status: 200,
    headers: [['content-type', 'text/plain']],
    body: ['This is plain text rather than useful catalogue data.'],
  };
  expect(await h.directory().fingerprint(h.request())).toMatchObject({
    kind: 'fresh',
    isShop: 'unknown',
  });
});

it('retains a direct-price shop after an evidence-free inspection and when a cached result is reused', async () => {
  const h = setup();
  tmp.db.orm
    .update(schema.store)
    .set({ isShop: 'yes', lastOkAt: h.clock.iso(), readRoute: 'json_ld', searchRoute: 'adapter' })
    .run();
  expect(await h.directory().fingerprint(h.request())).toMatchObject({
    kind: 'fresh',
    isShop: 'yes',
    evidence: { productMarkup: false, productSitemap: false },
  });
  expect(await h.directory().fingerprint(h.request())).toMatchObject({
    kind: 'cached',
    isShop: 'yes',
  });
  expect(h.row()).toMatchObject({
    isShop: 'yes',
    source: 'pasted',
    trustTier: 'caution',
    trustReasons: ['operator'],
    readRoute: 'json_ld',
    searchRoute: 'adapter',
  });
});

it('honours a block set during a probe and rejects a mismatched origin before a request', async () => {
  const h = setup();
  await expect(
    h.directory().fingerprint({ ...h.request(), origin: 'https://elsewhere.example' }),
  ).rejects.toThrow(/origin/);
  expect(h.net.hops).toHaveLength(0);
  const pending = h.directory().fingerprint(h.request());
  tmp.db.orm.update(schema.store).set({ trustTier: 'blocked' }).run();
  expect(await pending).toEqual({ kind: 'blocked' });
  expect(h.row()).toMatchObject({
    trustTier: 'blocked',
    fingerprintedAt: null,
    fingerprint: null,
    isShop: 'unknown',
  });
  const count = h.net.hops.length;
  expect(await h.directory().fingerprint(h.request())).toEqual({ kind: 'blocked' });
  expect(h.net.hops).toHaveLength(count);
});

it.each([null, 10000])(
  'keeps direct-price proof separate from health after a sweep with sticker %s',
  async (sticker) => {
    const h = setup();
    h.replies[home] = body('<div itemscope itemtype="https://schema.org/Product">Kettle</div>');
    expect(await h.directory().fingerprint(h.request())).toMatchObject({ isShop: 'yes' });
    const url = `${home}p/kettle`;
    const listingId = insertListing(tmp.db, h.clock, { storeId: h.storeId, url });
    follow(tmp.db, insertWatch(tmp.db, h.clock), listingId);
    h.replies[url] = body('Kettle availability');
    const sweep = await checkListing(
      depsOf(
        tmp,
        h.clock,
        async (req, _readers, ctx) => {
          const page = await ctx.get({ url: req.url, rung: 'http' });
          expect(page.outcome.kind).toBe('ok');
          const read = readOf({
            sticker,
            availability: sticker === null ? 'out' : 'in',
            method: 'json_ld',
            rung: 'http',
          });
          return { kind: 'read', read, methods: [], candidates: read.candidates };
        },
        [],
        { fetcher: h.fetcher },
      ),
      listingId,
      { force: true },
    );
    expect(sweep.outcome.kind).toBe('read');
    expect(h.row()?.lastOkAt).not.toBeNull();
    h.clock.advance(31 * 24 * 60 * MIN);
    h.replies[home] = body('');
    expect(await h.directory().fingerprint(h.request())).toMatchObject({
      kind: 'fresh',
      isShop: sticker === null ? 'no' : 'yes',
      evidence: { platform: 'unknown', productMarkup: false, productSitemap: false },
    });
  },
);

it('replaces a platform learned from an expired fingerprint when the storefront moves', async () => {
  const h = setup();
  h.replies[home] = body('<meta name="generator" content="Shopify">');
  expect(await h.directory().fingerprint(h.request())).toMatchObject({
    evidence: { platform: 'shopify' },
  });
  expect(h.row()?.platform).toBe('shopify');
  h.clock.advance(31 * 24 * 60 * MIN);
  h.replies[home] = body('<meta name="generator" content="WooCommerce">');
  h.replies[`${home}wp-json/wc/store/v1/products?per_page=1`] = { status: 404 };
  expect(await h.directory().fingerprint(h.request())).toMatchObject({
    evidence: { platform: 'woo' },
  });
  expect(h.row()?.platform).toBe('woo');
});

it('only reuses direct platform evidence at its recorded origin', async () => {
  const h = setup();
  tmp.db.orm
    .update(schema.store)
    .set({
      platform: 'shopify',
      platformEvidence: `direct_read ${origin}`,
      lastOkAt: h.clock.iso(),
    })
    .run();
  const foreign = 'http://shop.example';
  for (const [url, reply] of Object.entries(h.replies))
    h.replies[url.replace(origin, foreign)] = reply;
  expect(await h.directory().fingerprint({ ...h.request(), origin: foreign })).toMatchObject({
    isShop: 'no',
    evidence: { platform: 'unknown', platformEvidence: null },
  });
  expect(await h.directory().fingerprint(h.request())).toMatchObject({
    isShop: 'yes',
    evidence: { platform: 'shopify', platformEvidence: 'prior_read' },
  });
  expect(h.row()).toMatchObject({ platform: 'shopify', platformEvidence: `direct_read ${origin}` });
});

it('persists factual labels from visible, same-store home evidence without saving address or payment text', async () => {
  const h = setup();
  h.replies[home] =
    body(`<a href="/policies/returns">Returns policy</a><a href="/legal">Impressum</a>
    <address>428 Confidential Market Street, Halifax</address>
    <p>We only accept <strong>prepayment</strong> by bank transfer.</p>`);
  const result = await h.directory().fingerprint(h.request());
  expect(result).toMatchObject({
    kind: 'fresh',
    evidence: {
      storefrontTrust: {
        returnPolicy: true,
        imprint: true,
        postalAddress: true,
        prepaymentOnly: true,
      },
      wireRequests: 5,
    },
  });
  const row = h.row();
  expect(row).toMatchObject({
    trustTier: 'caution',
    trustReasons: [
      'operator',
      'Storefront links to a returns policy',
      'Storefront links to an imprint or legal notice',
      'Storefront displays a postal address',
      'Storefront states prepayment only',
    ],
  });
  expect(JSON.stringify(row)).not.toMatch(
    /Confidential|428|Halifax|bank transfer|policies\/returns/,
  );
  await h.directory().fingerprint(h.request());
  expect(h.net.hops).toHaveLength(5);
  h.clock.advance(31 * 24 * 60 * MIN);
  // The <template> line passes whatever visible.ts does: parse5 keeps template content in a
  // separate fragment that the visible walk never enters. It guards against a walk that does
  // descend into template content, as html.ts's own walk does.
  h.replies[home] = body(`<a href="https://outside.example/policy">Refund Policy</a>
    <a href="#footer">Imprint</a><address>Contact our team</address><p>We don't require prepayment only.</p>
    <div hidden><p>Prepayment only</p><a href="/policy">Returns policy</a></div>
    <div style="display:none"><address>123 Hidden Street</address></div>
    <dialog><a href="/policy">Returns policy</a><p>Prepayment only</p></dialog>
    <details><summary>International orders</summary><p>We only accept prepayment.</p></details>
    <a href="/en-us/policies/refund">Returns policy</a>
    <template><a href="/notice">Imprint</a></template>
    <script>Prepayment only</script><p>Prepayment only for a custom order.</p>`);
  expect(await h.directory().fingerprint(h.request())).toMatchObject({
    evidence: {
      storefrontTrust: {
        returnPolicy: false,
        imprint: false,
        postalAddress: false,
        prepaymentOnly: false,
      },
    },
  });
  expect(h.row()).toMatchObject({ trustTier: 'caution', trustReasons: ['operator'] });
});

it('does not attribute home evidence redirected to a different market or policy links resolved through a foreign base', async () => {
  const h = setup();
  h.replies[home] = { status: 302, headers: [['location', `${home}fr-ca/`]] };
  h.replies[`${home}fr-ca/`] = body('<p>Prepayment only</p><a href="/returns">Returns policy</a>');
  expect(await h.directory().fingerprint(h.request())).toMatchObject({
    evidence: { storefrontTrust: null },
  });
  expect(h.row()?.trustReasons).toEqual(['operator']);
  h.clock.advance(31 * 24 * 60 * MIN);
  // The document's first base outside a template decides; one inside a template does not.
  h.replies[home] = body(
    '<template><base href="/"></template><base href="https://outside.example/"><a href="/policy">Returns policy</a>',
  );
  expect(await h.directory().fingerprint(h.request())).toMatchObject({
    evidence: { storefrontTrust: { returnPolicy: false } },
  });
  expect(h.row()?.trustReasons).toEqual(['operator']);
});

it('drops its storefront reasons when a later fingerprint has no home evidence behind them', async () => {
  const h = setup();
  h.replies[home] = body('<a href="/returns">Returns policy</a><p>Prepayment only</p>');
  await h.directory().fingerprint(h.request());
  expect(h.row()?.trustReasons).toEqual([
    'operator',
    'Storefront links to a returns policy',
    'Storefront states prepayment only',
  ]);
  h.clock.advance(31 * 24 * 60 * MIN);
  h.replies[home] = { status: 302, headers: [['location', `${home}fr-ca/`]] };
  h.replies[`${home}fr-ca/`] = body('<a href="/returns">Returns policy</a>');
  expect(await h.directory().fingerprint(h.request())).toMatchObject({
    kind: 'fresh',
    evidence: { storefrontTrust: null },
  });
  expect(h.row()?.trustReasons).toEqual(['operator']);
  // A readable home under the selected market brings them back.
  h.clock.advance(31 * 24 * 60 * MIN);
  h.replies[home] = body('<a href="/returns">Returns policy</a>');
  await h.directory().fingerprint(h.request());
  expect(h.row()?.trustReasons).toEqual(['operator', 'Storefront links to a returns policy']);
});

it('keeps the Tranco reason in step with the local list on each fresh fingerprint, leaving the tier alone', async () => {
  const h = setup('www.northshop.ca');
  const fresh = async () => {
    h.clock.advance(31 * 24 * 60 * MIN);
    expect(await h.directory().fingerprint(h.request())).toMatchObject({ kind: 'fresh' });
    return h.row();
  };
  trancoList('PY22J', '2026-11-26', ['google.com', 'northshop.ca']);
  h.replies[h.base] = body('<a href="/returns">Returns policy</a>');
  expect(await fresh()).toMatchObject({
    trustTier: 'caution',
    trustReasons: [
      'operator',
      'Storefront links to a returns policy',
      'northshop.ca is in the Tranco top 1M (rank 2, list PY22J of 2026-11-26)',
    ],
  });
  // A cached fingerprint writes nothing.
  trancoList('Z2XKG', '2026-11-28', ['northshop.ca']);
  expect(await h.directory().fingerprint(h.request())).toMatchObject({ kind: 'cached' });
  expect(h.row()?.trustReasons).toHaveLength(3);
  // A newer list replaces the reason; the page reasons stay as the page has them.
  expect((await fresh())?.trustReasons).toEqual([
    'operator',
    'Storefront links to a returns policy',
    'northshop.ca is in the Tranco top 1M (rank 1, list Z2XKG of 2026-11-28)',
  ]);
  // A list that no longer ranks the domain removes it, and so does having no list.
  trancoList('ABCDE', '2026-11-29', ['google.com']);
  expect((await fresh())?.trustReasons).toEqual([
    'operator',
    'Storefront links to a returns policy',
  ]);
  trancoList('Z2XKG', '2026-11-28', ['northshop.ca']);
  expect((await fresh())?.trustReasons).toHaveLength(3);
  trancoList('', '', []);
  expect(await fresh()).toMatchObject({
    trustTier: 'caution',
    trustReasons: ['operator', 'Storefront links to a returns policy'],
  });
});

it('reads the visible summary and open dialogs, and scopes explicit policy markets', async () => {
  const h = setup();
  tmp.db.orm.update(schema.store).set({ marketPrefix: '/en-ca' }).run();
  h.replies[home + 'en-ca/'] = body(`<details><summary><a href="/en-ca/legal">Imprint</a></summary>
    <p>We only accept prepayment.</p></details><dialog open><address>12 Maple Street</address></dialog>
    <a href="/en-us/returns">Returns policy</a>`);
  expect(await h.directory().fingerprint(h.request())).toMatchObject({
    evidence: {
      storefrontTrust: {
        returnPolicy: false,
        imprint: true,
        postalAddress: true,
        prepaymentOnly: false,
      },
    },
  });
});
