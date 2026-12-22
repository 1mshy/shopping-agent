// Choosing the stores to read from a web search's hits (pickCandidates). Store countries and
// "searchable" in the fixture case are what the predecessor's catalogue said of each host
// (store_country, _catalog_searches, run offline with no learned recipe, as its test's empty
// database has none); here they come from the store directory.
import type { CandidateFilterCase, CandidateInput, SearchHit, UserMarket } from '../contract.ts';
import { P1S_HITS } from './p1s-searxng.ts';

const TEST = 'pricewatch/tests/test_web_discovery.py';
const SOURCE = 'pricewatch/src/pricewatch/web_discovery.py';
const P1S = 'Bambu Lab P1S Combo';

const CANADA: UserMarket = { country: 'CA', currency: 'CAD' };
const USA: UserMarket = { country: 'US', currency: 'USD' };
const GERMANY: UserMarket = { country: 'DE', currency: 'EUR' };

const ranPick = (note: string) =>
  ({
    file: SOURCE,
    at: 'pick_candidates (lines 415-463), with clean_url, denied, product_signal and _country_rank',
    how: 'running the function offline',
    note,
  }) as const;
const spec = (at: string, note?: string) =>
  note === undefined
    ? ({ file: 'docs/spec.md', at, how: 'spec' } as const)
    : ({ file: 'docs/spec.md', at, how: 'spec', note } as const);

const hit = (url: string, title = P1S, snippet = '', engine = 'duckduckgo'): SearchHit => ({
  url,
  title,
  snippet,
  engine,
});

type PickCase = Extract<CandidateFilterCase, { subject: 'pickCandidates' }>;
const pick = (
  id: string,
  what: string,
  input: CandidateInput,
  expected: PickCase['expected'],
  from: PickCase['from'],
  extra: Pick<PickCase, 'divergence' | 'specSilent'> = {},
): PickCase => ({ id, what, subject: 'pickCandidates', input, expected, from, ...extra });

// What the predecessor's catalogue knew of the fixture's hosts.
const P1S_KNOWN = [
  { host: 'ca.store.bambulab.com', country: 'CA', searchable: false },
  { host: 'us.store.bambulab.com', country: 'US', searchable: false },
  { host: 'memoryexpress.com', country: 'CA', searchable: false },
  { host: 'bestbuy.ca', country: 'CA', searchable: true },
  { host: 'canadacomputers.com', country: 'CA', searchable: true },
  { host: 'amazon.ca', country: 'CA', searchable: true },
  { host: '3dprintingcanada.com', country: 'CA', searchable: true },
  { host: 'digitmakers.ca', country: 'CA', searchable: true },
] as const;

const BESTBUY =
  'https://www.bestbuy.ca/en-ca/product/bambu-lab-p1s-combo-enclosed-fdm-3d-printer-multi-colour-printing-built-in-camera-auto-bed-leveling-500mm-s-300c-256-x-256-x-256mm-build-volume/19854442';
const CANADA_COMPUTERS =
  'https://www.canadacomputers.com/en/fdm-3d-printer/280601/bambu-lab-p1s-combo-3d-printer-bilingual-packaging-pf001-usa001-ca.html';

const P1S_STORES = {
  caStore: {
    host: 'ca.store.bambulab.com',
    country: 'CA',
    links: [{ hit: 0, url: 'https://ca.store.bambulab.com/products/p1s', signal: 'path' }],
  },
  memoryExpress: {
    host: 'memoryexpress.com',
    country: 'CA',
    links: [{ hit: 13, url: 'https://www.memoryexpress.com/Products/MX00132711', signal: 'path' }],
  },
  bestBuy: { host: 'bestbuy.ca', country: 'CA', links: [{ hit: 2, url: BESTBUY, signal: 'path' }] },
  canadaComputers: {
    host: 'canadacomputers.com',
    country: 'CA',
    links: [{ hit: 3, url: CANADA_COMPUTERS, signal: 'sku' }],
  },
  amazon: {
    host: 'amazon.ca',
    country: 'CA',
    links: [
      {
        hit: 6,
        url: 'https://www.amazon.ca/Bambu-Lab-P1S-Combo-Printer/dp/B0DMQ9SKP9',
        signal: 'path',
      },
      {
        hit: 8,
        url: 'https://www.amazon.ca/Bambu-Lab-P1S-Combo-Materials/dp/B0CHDS1DMC',
        signal: 'path',
      },
    ],
  },
  printingCanada: {
    host: '3dprintingcanada.com',
    country: 'CA',
    links: [
      {
        hit: 9,
        url: 'https://3dprintingcanada.com/products/bambu-lab-p1s-combo-3d-bundle',
        signal: 'path',
      },
      {
        hit: 30,
        url: 'https://3dprintingcanada.com/products/bambu-lab-p1s-ams-2-pro-combo',
        signal: 'path',
      },
    ],
  },
  digitmakers: {
    host: 'digitmakers.ca',
    country: 'CA',
    links: [
      {
        hit: 36,
        url: 'https://www.digitmakers.ca/products/bambu-lab-p1s-combo-3d-printer',
        signal: 'path',
      },
    ],
  },
  usStore: {
    host: 'us.store.bambulab.com',
    country: 'US',
    links: [
      { hit: 28, url: 'https://us.store.bambulab.com/products/a1', signal: 'path' },
      { hit: 34, url: 'https://us.store.bambulab.com/products/p1s', signal: 'path' },
    ],
  },
} as const;

// Every hit of the fixture that is not a candidate, and why (hits 0-37).
const P1S_DROPPED = [
  { hit: 1, reason: 'duplicate' },
  { hit: 4, reason: 'duplicate' },
  { hit: 5, reason: 'duplicate' },
  { hit: 7, reason: 'not_a_product_page' }, // bambulab.com/en-ca
  { hit: 10, reason: 'duplicate' },
  { hit: 11, reason: 'duplicate' },
  { hit: 12, reason: 'duplicate' },
  { hit: 14, reason: 'not_a_product_page' }, // collections/p1-series
  { hit: 15, reason: 'duplicate' },
  { hit: 16, reason: 'not_a_product_page' }, // the CA store's home
  { hit: 17, reason: 'duplicate' },
  { hit: 18, reason: 'not_a_product_page' }, // download/studio
  { hit: 19, reason: 'duplicate' },
  { hit: 20, reason: 'denied_host' }, // makerworld.com
  { hit: 21, reason: 'duplicate' },
  { hit: 22, reason: 'not_a_product_page' }, // collections/3d-printer
  { hit: 23, reason: 'duplicate' },
  { hit: 24, reason: 'not_a_product_page' }, // Best Buy's collection
  { hit: 25, reason: 'duplicate' },
  { hit: 26, reason: 'not_a_product_page' }, // 3D Printing Canada's collection
  { hit: 27, reason: 'duplicate' },
  { hit: 29, reason: 'duplicate' },
  { hit: 31, reason: 'per_host_cap' }, // 3D Printing Canada's third product link
  { hit: 32, reason: 'denied_host' }, // wiki.bambulab.com
  { hit: 33, reason: 'duplicate' },
  { hit: 35, reason: 'duplicate' },
  { hit: 37, reason: 'not_a_product_page' }, // bambulab.com/en-ca/p1
] as const;

const TITLE_SCORE_DIVERGENCE =
  "The predecessor ordered stores of one country rank and searchability by how well the search engine's title matched the query (matching.score, rapidfuzz), which put memoryexpress.com (title score 100) before ca.store.bambulab.com (55). Here the engine's title is never read: the order is the first hit's position, so the CA store (hit 0) comes before Memory Express (hit 13). The test's assertions (two links at most, no duplicate host, nothing denied, Canadian stores before the US storefront, memoryexpress.com before amazon.ca) all still hold.";

const FOUR_SHOPS = [
  'shop.example.de',
  'shop.example.co.uk',
  'printcanada.com',
  'shop.example.ca',
].map((host) => hit(`https://${host}/products/bambu-lab-p1s-combo`));
const shop = (host: string, n: number) => ({
  host,
  country: host.endsWith('.ca')
    ? 'CA'
    : host.endsWith('.de')
      ? 'DE'
      : host.endsWith('.co.uk')
        ? 'GB'
        : null,
  links: [{ hit: n, url: `https://${host}/products/bambu-lab-p1s-combo`, signal: 'path' as const }],
});

const dotComs = (n: number) =>
  Array.from({ length: n }, (_, i) =>
    hit(`https://shop${String(i).padStart(2, '0')}.com/products/bambu-lab-p1s-combo`),
  );
const dotComStore = (i: number, at = i) => ({
  host: `shop${String(i).padStart(2, '0')}.com`,
  country: null,
  links: [
    {
      hit: at,
      url: `https://shop${String(i).padStart(2, '0')}.com/products/bambu-lab-p1s-combo`,
      signal: 'path' as const,
    },
  ],
});

// The shapes of the answers measured on 2026-12-22, with invented tokens and video ids: Brave's web
// results carried a redirect path and no host (SearXNG issue 6967), its videos a real link.
const cloaked = (token: string) => hit(`http:///go/v1/${token}`, P1S, '', 'brave');
const video = (id: string) => hit(`https://www.youtube.com/watch?v=${id}`, P1S, '', 'brave');
const STAPLES = 'https://www.staples.ca/products/3135031-en-logitech-mx-master-3s';
const linkRule = spec(
  'S§5.3 URL candidate filter ("A link whose host, as a URL parser reads it, is a single label is not a link")',
);

export const pickCases: readonly CandidateFilterCase[] = [
  pick(
    'p1s-search-two-per-store-country-first',
    "The predecessor's real P1S search: two links per store at most, Canadian stores first, the ones the directory cannot search before those it can, nothing denied, no listing page",
    { hits: P1S_HITS, query: P1S, market: CANADA, known: P1S_KNOWN },
    {
      stores: [
        P1S_STORES.caStore,
        P1S_STORES.memoryExpress,
        P1S_STORES.bestBuy,
        P1S_STORES.canadaComputers,
        P1S_STORES.amazon,
        P1S_STORES.printingCanada,
        P1S_STORES.digitmakers,
        P1S_STORES.usStore,
      ],
      dropped: P1S_DROPPED,
    },
    [
      {
        file: TEST,
        at: 'test_at_most_two_pages_per_store_and_the_users_country_first',
        how: 'test assertion',
      },
      ranPick(
        'pick_candidates(merged, P1S, region="CA", max_hosts=25) returned memoryexpress.com [13], ca.store.bambulab.com [0], bestbuy.ca [2], canadacomputers.com [3], amazon.ca [6, 8], 3dprintingcanada.com [9, 30], digitmakers.ca [36], us.store.bambulab.com [28, 34]',
      ),
    ],
    { divergence: TITLE_SCORE_DIVERGENCE },
  ),
  pick(
    'p1s-search-three-hosts',
    'The same search limited to three stores keeps the first three in reading order',
    { hits: P1S_HITS, query: P1S, market: CANADA, known: P1S_KNOWN, limits: { hosts: 3 } },
    {
      stores: [P1S_STORES.caStore, P1S_STORES.memoryExpress, P1S_STORES.bestBuy],
      dropped: [
        ...P1S_DROPPED,
        ...[3, 6, 8, 9, 28, 30, 34, 36].map((n) => ({ hit: n, reason: 'host_cap' as const })),
      ].sort((a, b) => a.hit - b.hit),
    },
    [
      {
        file: TEST,
        at: 'test_at_most_two_pages_per_store_and_the_users_country_first (len(pick_candidates(..., max_hosts=3)) == 3)',
        how: 'test assertion',
      },
      ranPick('max_hosts=3 returned memoryexpress.com, ca.store.bambulab.com, bestbuy.ca'),
    ],
    {
      divergence: `${TITLE_SCORE_DIVERGENCE} A link of a store past the limit is dropped as host_cap; a third link of a store is per_host_cap even when its store is then cut (hit 31).`,
    },
  ),
  pick(
    'dot-com-shop-before-another-countrys-storefront',
    'For a Canadian shopper: the .ca shop, then the .com that names no country, then other countries in hit order',
    { hits: FOUR_SHOPS, query: P1S, market: CANADA },
    {
      stores: [
        shop('shop.example.ca', 3),
        shop('printcanada.com', 2),
        shop('shop.example.de', 0),
        shop('shop.example.co.uk', 1),
      ],
      dropped: [],
    },
    [
      {
        file: TEST,
        at: 'test_a_dot_com_shop_is_read_before_another_countrys_storefront',
        how: 'test assertion',
      },
      ranPick(
        'region="CA" returned shop.example.ca, printcanada.com, shop.example.de, shop.example.co.uk',
      ),
    ],
  ),
  pick(
    'us-shopper-gets-the-dot-com-first',
    'For a US shopper the same hits put the .com first: no other host is in the US',
    { hits: FOUR_SHOPS, query: P1S, market: USA },
    {
      stores: [
        shop('printcanada.com', 2),
        shop('shop.example.de', 0),
        shop('shop.example.co.uk', 1),
        shop('shop.example.ca', 3),
      ],
      dropped: [],
    },
    [
      {
        file: TEST,
        at: 'test_a_dot_com_shop_is_read_before_another_countrys_storefront ("a US shopper\'s own market is .com")',
        how: 'test assertion',
      },
      ranPick(
        'region="US" returned printcanada.com, shop.example.de, shop.example.co.uk, shop.example.ca',
      ),
    ],
    {
      divergence:
        'Same order, other reason: the predecessor ranked printcanada.com as a US store (region_for_host reads .com as US); here a .com names no country (S§5.2, hostMarket), so it is in the middle tier and first only because no host is in the US.',
    },
  ),
  pick(
    'us-storefront-before-a-dot-com',
    'For a US shopper a storefront named for the US comes before a .com that names no country',
    {
      hits: [
        hit('https://printcanada.com/products/bambu-lab-p1s-combo'),
        hit('https://us.store.example.com/products/bambu-lab-p1s-combo'),
      ],
      query: P1S,
      market: USA,
    },
    {
      stores: [
        {
          host: 'us.store.example.com',
          country: 'US',
          links: [
            {
              hit: 1,
              url: 'https://us.store.example.com/products/bambu-lab-p1s-combo',
              signal: 'path',
            },
          ],
        },
        {
          host: 'printcanada.com',
          country: null,
          links: [
            { hit: 0, url: 'https://printcanada.com/products/bambu-lab-p1s-combo', signal: 'path' },
          ],
        },
      ],
      dropped: [],
    },
    [
      ranPick(
        'region="US" returned printcanada.com [0], us.store.example.com [1]: both ranked 0, then by title and position',
      ),
      spec('S§5.2 currency resolution ("a .com is never USD"); packages/core hostMarket'),
    ],
    {
      divergence:
        'The predecessor counted every .com as a US store, so the two tied and hit order put printcanada.com first. A .com names no market here.',
    },
  ),
  pick(
    'directory-country-of-a-dot-com',
    'A .com the directory knows as Canadian ranks with the Canadian stores',
    {
      hits: [
        hit('https://shop.example.de/products/bambu-lab-p1s-combo'),
        hit('https://www.canadacomputers.com/en/280601/bambu-lab-p1s-combo.html'),
        hit('https://shop.example.ca/products/bambu-lab-p1s-combo'),
      ],
      query: P1S,
      market: CANADA,
      known: [{ host: 'canadacomputers.com', country: 'CA', searchable: false }],
    },
    {
      stores: [
        {
          host: 'canadacomputers.com',
          country: 'CA',
          links: [
            {
              hit: 1,
              url: 'https://www.canadacomputers.com/en/280601/bambu-lab-p1s-combo.html',
              signal: 'sku',
            },
          ],
        },
        shop('shop.example.ca', 2),
        shop('shop.example.de', 0),
      ],
      dropped: [],
    },
    [
      {
        file: SOURCE,
        at: "store_country (lines 286-294): the catalogue's country when the host name says only .com",
        how: 'reading the function',
      },
    ],
  ),
  pick(
    'stores-the-directory-searches-come-later',
    'Within one country, a store the directory cannot search yet is read before one it can',
    {
      hits: [
        hit('https://www.amazon.ca/Bambu-Lab-P1S-Combo-Printer/dp/B0DMQ9SKP9'),
        hit('https://www.memoryexpress.com/Products/MX00132711'),
      ],
      query: P1S,
      market: CANADA,
      known: [
        { host: 'amazon.ca', country: 'CA', searchable: true },
        { host: 'memoryexpress.com', country: 'CA', searchable: false },
      ],
    },
    {
      stores: [
        {
          host: 'memoryexpress.com',
          country: 'CA',
          links: [
            { hit: 1, url: 'https://www.memoryexpress.com/Products/MX00132711', signal: 'path' },
          ],
        },
        {
          host: 'amazon.ca',
          country: 'CA',
          links: [
            {
              hit: 0,
              url: 'https://www.amazon.ca/Bambu-Lab-P1S-Combo-Printer/dp/B0DMQ9SKP9',
              signal: 'path',
            },
          ],
        },
      ],
      dropped: [],
    },
    [
      {
        file: TEST,
        at: 'test_at_most_two_pages_per_store_and_the_users_country_first ("within Canada, stores the catalog cannot search are read first")',
        how: 'test assertion',
      },
    ],
  ),
  pick(
    'euro-storefront-for-a-euro-shopper',
    "A German shopper: the store's euro-area storefront ranks with German stores, before a .com and the US storefront",
    {
      hits: [
        hit('https://printshop.com/products/bambu-lab-p1s-combo'),
        hit('https://us.store.bambulab.com/products/p1s'),
        hit('https://eu.store.bambulab.com/products/p1s'),
        hit('https://shop.example.de/products/bambu-lab-p1s-combo'),
      ],
      query: P1S,
      market: GERMANY,
    },
    {
      stores: [
        {
          host: 'eu.store.bambulab.com',
          country: 'EU',
          links: [{ hit: 2, url: 'https://eu.store.bambulab.com/products/p1s', signal: 'path' }],
        },
        shop('shop.example.de', 3),
        {
          host: 'printshop.com',
          country: null,
          links: [
            { hit: 0, url: 'https://printshop.com/products/bambu-lab-p1s-combo', signal: 'path' },
          ],
        },
        {
          host: 'us.store.bambulab.com',
          country: 'US',
          links: [{ hit: 1, url: 'https://us.store.bambulab.com/products/p1s', signal: 'path' }],
        },
      ],
      dropped: [],
    },
    [
      ranPick(
        'region="DE" returned shop.example.de, printshop.com, us.store.bambulab.com, eu.store.bambulab.com: "EU" is not "DE", so the euro storefront was ranked with foreign stores',
      ),
      {
        file: 'pricewatch/tests/test_preferences.py',
        at: 'test_storefront_falls_back_to_a_shared_currency (the predecessor searched eu.store for a German shopper)',
        how: 'test assertion',
      },
    ],
    {
      divergence:
        "The predecessor ranked eu.store.bambulab.com last for a German shopper, although its own storefront choice (regional-url area, search-a-shared-currency-storefront) sends that shopper there. Here a storefront for the euro area counts as the shopper's own market when the shopper pays in euros. The spec does not say; recorded as a choice for the owner.",
    },
  ),
  pick(
    'two-links-per-host',
    'A third product link to one host is dropped; www. and the bare host are one host',
    {
      hits: [
        hit('https://shop.example/products/a'),
        hit('https://www.shop.example/products/b'),
        // Corrected after the first commit: the input was /products/c, and "c" is a category
        // segment (_LISTING_SEGMENTS), so that hit was no product page and never reached the cap.
        // The predecessor gives the same stores for /products/gamma. The expectation is unchanged.
        hit('https://shop.example/products/gamma'),
        hit('https://other.example/products/d'),
      ],
      query: P1S,
      market: CANADA,
    },
    {
      stores: [
        {
          host: 'shop.example',
          country: null,
          links: [
            { hit: 0, url: 'https://shop.example/products/a', signal: 'path' },
            { hit: 1, url: 'https://www.shop.example/products/b', signal: 'path' },
          ],
        },
        {
          host: 'other.example',
          country: null,
          links: [{ hit: 3, url: 'https://other.example/products/d', signal: 'path' }],
        },
      ],
      dropped: [{ hit: 2, reason: 'per_host_cap' }],
    },
    [
      spec('S§5.3 URL candidate filter ("≤2 links per host")'),
      ranPick(
        'returned shop.example [a, b] and other.example [d] for both /products/c and /products/gamma; host_of strips "www."; product_signal(".../products/c") is None, product_signal(".../products/gamma") is "path"',
      ),
    ],
  ),
  pick(
    'twenty-five-hosts',
    'Twenty-seven stores of one rank: the first twenty-five in hit order are read',
    { hits: dotComs(27), query: P1S, market: CANADA },
    {
      stores: Array.from({ length: 25 }, (_, i) => dotComStore(i)),
      dropped: [
        { hit: 25, reason: 'host_cap' },
        { hit: 26, reason: 'host_cap' },
      ],
    },
    [
      spec('S§5.3 URL candidate filter ("≤25 hosts")'),
      ranPick('max_hosts=25 over shop00.com … shop26.com returned shop00.com … shop24.com'),
    ],
  ),
  pick(
    'host-limit-keeps-the-users-country',
    'The host limit is applied after ordering: a Canadian store found last still makes the cut',
    {
      hits: [...dotComs(26), hit('https://shop.example.ca/products/bambu-lab-p1s-combo')],
      query: P1S,
      market: CANADA,
    },
    {
      stores: [
        shop('shop.example.ca', 26),
        ...Array.from({ length: 24 }, (_, i) => dotComStore(i)),
      ],
      dropped: [
        { hit: 24, reason: 'host_cap' },
        { hit: 25, reason: 'host_cap' },
      ],
    },
    [
      spec('S§5.3 URL candidate filter ("≤25 hosts, the user\'s country first")'),
      ranPick('returned shop.example.ca, then shop00.com … shop23.com'),
    ],
  ),
  pick(
    'no-hosts-allowed',
    'A host limit of zero reads nothing',
    {
      hits: [hit('https://shop.example/products/x')],
      query: P1S,
      market: CANADA,
      limits: { hosts: 0 },
    },
    { stores: [], dropped: [{ hit: 0, reason: 'host_cap' }] },
    [ranPick('max_hosts=0 returned []')],
  ),
  pick(
    'a-snippet-price-is-never-carried',
    'Titles and snippets quoting prices leave no trace in the result: only the clean URL, the hit and its signal',
    {
      hits: [
        hit(
          'https://3dprintingcanada.com/products/bambu-lab-p1s-combo-3d-bundle',
          'Bambu Lab P1S Combo – $1,149.00 CAD',
          'In stock. Was $1,299.00, now $1,149.00. Free shipping over $99.',
          'bing',
        ),
        hit(
          'https://www.digitmakers.ca/products/bambu-lab-p1s-combo-3d-printer',
          'P1S Combo for CA$999',
          'Sale price $999.00 Regular price $1,199.00',
          'brave',
        ),
      ],
      query: P1S,
      market: CANADA,
    },
    {
      stores: [
        {
          host: 'digitmakers.ca',
          country: 'CA',
          links: [
            {
              hit: 1,
              url: 'https://www.digitmakers.ca/products/bambu-lab-p1s-combo-3d-printer',
              signal: 'path',
            },
          ],
        },
        {
          host: '3dprintingcanada.com',
          country: null,
          links: [
            {
              hit: 0,
              url: 'https://3dprintingcanada.com/products/bambu-lab-p1s-combo-3d-bundle',
              signal: 'path',
            },
          ],
        },
      ],
      dropped: [],
    },
    [
      spec(
        'S§5.3 URL candidate filter ("A snippet\'s price is never used"); S§2 invariant 1',
        'No directory entry is given, so the .ca shop is the Canadian one and the .com names no country',
      ),
      {
        file: SOURCE,
        at: 'module docstring ("A search snippet\'s \\"$129\\" is never a price")',
        how: 'reading the function',
      },
    ],
  ),
  pick(
    'tracking-and-fragment-make-a-duplicate',
    'A hit that differs from an earlier one only by utm_* parameters and a fragment is the same page',
    {
      hits: [
        hit('https://shop.example/products/x?utm_source=a#reviews'),
        hit('https://shop.example/products/x'),
      ],
      query: P1S,
      market: CANADA,
    },
    {
      stores: [
        {
          host: 'shop.example',
          country: null,
          links: [{ hit: 0, url: 'https://shop.example/products/x', signal: 'path' }],
        },
      ],
      dropped: [{ hit: 1, reason: 'duplicate' }],
    },
    [
      { file: TEST, at: 'test_tracking_parameters_go_but_a_variant_stays', how: 'test assertion' },
      ranPick('returned one link, https://shop.example/products/x'),
    ],
  ),
  pick(
    'shopify-attribution-is-kept',
    "Shopify's search attribution (_pos, _psq) is kept by the watch-intake normalisation, so these are two links",
    {
      hits: [
        hit('https://shop.example/products/x?variant=123&_pos=1&_psq=x'),
        hit('https://shop.example/products/x?variant=123'),
      ],
      query: P1S,
      market: CANADA,
    },
    {
      stores: [
        {
          host: 'shop.example',
          country: null,
          links: [
            {
              hit: 0,
              url: 'https://shop.example/products/x?_pos=1&_psq=x&variant=123',
              signal: 'path',
            },
            { hit: 1, url: 'https://shop.example/products/x?variant=123', signal: 'path' },
          ],
        },
      ],
      dropped: [],
    },
    [
      { file: TEST, at: 'test_tracking_parameters_go_but_a_variant_stays', how: 'test assertion' },
      ranPick(
        'returned one link, https://shop.example/products/x?variant=123 (the second hit was a duplicate)',
      ),
      {
        file: 'packages/core/src/watches/intake.ts',
        at: 'normaliseWatchInput: drops utm_*, fbclid, gclid, ref, ref_, tag only',
        how: 'reading the function',
      },
    ],
    {
      divergence:
        "The predecessor's clean_url also dropped msockid, srsltid, affid, mc_cid, mc_eid, _pos, _psq, _psid, _ss, _sid and rq, and kept the parameters' order. The clean URL here is the listing's url_canonical as watch intake writes it (normaliseWatchInput), which keeps those and sorts the parameters; the brief says the existing normalisation wins, so the two hits stay two links of one store. Reported to the owner.",
    },
  ),
  pick(
    'not-links-are-dropped',
    'A script, a mail address, another scheme, login details or nothing at all is not a link to read',
    {
      hits: [
        hit('https://user:pw@shop.example/products/x'),
        hit('javascript:alert(1)'),
        hit('mailto:shop@example.com'),
        hit('ftp://shop.example/products/y'),
        hit(''),
      ],
      query: P1S,
      market: CANADA,
    },
    {
      stores: [],
      dropped: [
        { hit: 0, reason: 'not_a_link' },
        { hit: 1, reason: 'not_a_link' },
        { hit: 2, reason: 'not_a_link' },
        { hit: 3, reason: 'not_a_link' },
        { hit: 4, reason: 'not_a_link' },
      ],
    },
    [
      {
        file: TEST,
        at: 'test_tracking_parameters_go_but_a_variant_stays (javascript:, mailto: give None)',
        how: 'test assertion',
      },
      ranPick('returned one store, "user:pw@shop.example", for the link with login details'),
      {
        file: 'packages/core/src/watches/intake.ts',
        at: 'normaliseWatchInput: a link must be http(s) with a host and no user-info',
        how: 'reading the function',
      },
    ],
    {
      divergence:
        'The predecessor kept a link with login details (and grouped it under the host "user:pw@shop.example"). The watch-intake normalisation refuses login details, so the hit is dropped.',
    },
  ),
  pick(
    'a-link-with-no-host',
    'A redirect path with no host (http:///go/v1/…) is not a link: parsed, its first path word reads as the host',
    { hits: [cloaked('AbZa8LIgK1Rq')], query: P1S, market: CANADA },
    { stores: [], dropped: [{ hit: 0, reason: 'not_a_link' }] },
    [linkRule],
  ),
  pick(
    'a-host-of-one-label',
    'A host of one label names no site on the web, whatever its path looks like',
    {
      hits: [
        hit('http://go/v1/abc'),
        hit('https://localhost/products/x'),
        hit('http://intranet/p/1'),
      ],
      query: P1S,
      market: CANADA,
    },
    {
      stores: [],
      dropped: [
        { hit: 0, reason: 'not_a_link' },
        { hit: 1, reason: 'not_a_link' },
        { hit: 2, reason: 'not_a_link' },
      ],
    },
    [linkRule],
  ),
  pick(
    'a-store-link-beside-one-with-no-host',
    'A store’s product link is kept when the hit before it has no host',
    {
      hits: [cloaked('Kq3vXw81Lm'), hit(STAPLES, 'Logitech MX Master 3S', '', 'yahoo')],
      query: 'Logitech MX Master 3S',
      market: CANADA,
    },
    {
      stores: [
        { host: 'staples.ca', country: 'CA', links: [{ hit: 1, url: STAPLES, signal: 'path' }] },
      ],
      dropped: [{ hit: 0, reason: 'not_a_link' }],
    },
    [spec('S§5.3 URL candidate filter (product-shaped paths)'), linkRule],
  ),
  pick(
    'a-shop-of-a-search-engine-company',
    'Yahoo’s shop in Taiwan has a host of its own: only Yahoo’s search and shopping-search hosts are denied',
    {
      hits: [hit('https://tw.buy.yahoo.com/gdsale/Logitech-MX-Master-3S-9876543.html')],
      query: 'Logitech MX Master 3S',
      market: CANADA,
    },
    {
      stores: [
        {
          host: 'tw.buy.yahoo.com',
          country: 'TW',
          links: [
            {
              hit: 0,
              url: 'https://tw.buy.yahoo.com/gdsale/Logitech-MX-Master-3S-9876543.html',
              signal: 'sku',
            },
          ],
        },
      ],
      dropped: [],
    },
    [
      spec(
        'S§5.3 URL candidate filter (deny list)',
        'A candidate on main before this case too. Whether the shop still trades was not checked; the item number is invented',
      ),
    ],
  ),
  pick(
    'an-ipv4-host',
    'An IPv4 address is four labels, so the rule about one label leaves it a candidate',
    { hits: [hit('http://192.0.2.1/products/x')], query: P1S, market: CANADA },
    {
      stores: [
        {
          host: '192.0.2.1',
          country: null,
          links: [{ hit: 0, url: 'http://192.0.2.1/products/x', signal: 'path' }],
        },
      ],
      dropped: [],
    },
    [
      {
        file: 'packages/core/src/discovery/candidates.ts',
        at: 'pickCandidates at commit afe9baf, before the rule about one label',
        how: 'running the function offline',
        note: 'The answer then and now; the fetch guard, not this filter, decides whether an address is read',
      },
    ],
    { specSilent: true },
  ),
  pick(
    'an-ipv6-host',
    'An IPv6 address is no host name, so it is not a link',
    { hits: [hit('https://[2001:db8::1]/products/x')], query: P1S, market: CANADA },
    { stores: [], dropped: [{ hit: 0, reason: 'not_a_link' }] },
    [
      {
        file: 'packages/core/src/discovery/candidates.ts',
        at: 'pickCandidates at commit afe9baf, before the rule about one label',
        how: 'running the function offline',
        note: 'normaliseHost gives null for a bracketed address',
      },
    ],
    { specSilent: true },
  ),
  pick(
    'an-answer-of-links-with-no-host',
    'Twenty results with no host and six videos: each is accounted for as what it is, and no store is read',
    {
      hits: [
        ...Array.from({ length: 20 }, (_, i) => cloaked(`Tk${String(i).padStart(2, '0')}xQ`)),
        ...Array.from({ length: 6 }, (_, i) => video(`vid0000000${i}`)),
      ],
      query: P1S,
      market: CANADA,
    },
    {
      stores: [],
      dropped: Array.from({ length: 26 }, (_, i) => ({
        hit: i,
        reason: i < 20 ? ('not_a_link' as const) : ('denied_host' as const),
      })),
    },
    [linkRule, spec('S§5.3 URL candidate filter (deny list; every hit returned with its reason)')],
  ),
  pick(
    'a-repeated-link-with-no-host',
    'The same link with no host twice is twice not a link, never a duplicate: that reason comes first',
    {
      hits: [cloaked('Rp7Yb2'), cloaked('Rp7Yb2'), video('vid00000009'), video('vid00000009')],
      query: P1S,
      market: CANADA,
    },
    {
      stores: [],
      dropped: [
        { hit: 0, reason: 'not_a_link' },
        { hit: 1, reason: 'not_a_link' },
        { hit: 2, reason: 'denied_host' },
        { hit: 3, reason: 'duplicate' },
      ],
    },
    [linkRule],
  ),
  pick(
    'denied-hosts-are-dropped',
    'A forum thread and a video are dropped by host, whatever their path looks like',
    {
      hits: [
        hit('https://www.reddit.com/r/BambuLab/comments/1abcde/p1s_combo_worth_it/'),
        hit('https://www.youtube.com/watch?v=abc123'),
        hit('https://ca.store.bambulab.com/products/p1s'),
      ],
      query: P1S,
      market: CANADA,
    },
    {
      stores: [
        {
          host: 'ca.store.bambulab.com',
          country: 'CA',
          links: [{ hit: 2, url: 'https://ca.store.bambulab.com/products/p1s', signal: 'path' }],
        },
      ],
      dropped: [
        { hit: 0, reason: 'denied_host' },
        { hit: 1, reason: 'denied_host' },
      ],
    },
    [
      {
        file: SOURCE,
        at: 'pick_candidates: "if not host or denied(host): continue" before product_signal',
        how: 'reading the function',
      },
    ],
  ),
  pick(
    'foreign-amazon-link-is-not-moved-here',
    "An amazon.com link stays amazon.com's: moving it to the user's storefront is the caller's step",
    {
      hits: [hit('https://www.amazon.com/Bambu-Lab-P1S-Combo/dp/B0DMQ9SKP9')],
      query: P1S,
      market: CANADA,
    },
    {
      stores: [
        {
          host: 'amazon.com',
          country: null,
          links: [
            {
              hit: 0,
              url: 'https://www.amazon.com/Bambu-Lab-P1S-Combo/dp/B0DMQ9SKP9',
              signal: 'path',
            },
          ],
        },
      ],
      dropped: [],
    },
    [
      {
        file: TEST,
        at: 'test_an_amazon_com_link_is_read_on_amazon_ca (the predecessor read https://www.amazon.ca/dp/<ASIN> for a Canadian shopper)',
        how: 'test assertion',
      },
      {
        file: SOURCE,
        at: "pick_candidates (lines 444-450): regional_url moves the link onto the shopper's storefront and counts it as that host's",
        how: 'reading the function',
      },
    ],
    {
      divergence:
        "The predecessor moved a link onto the shopper's regional storefront inside pick_candidates (regional_url, the Amazon adapter's ASIN rewrite) and counted it as that storefront's. Here the rewrite (regionalListingUrl) needs the store's storefronts from the directory, so the caller applies it to the hits before the filter; the filter only reads hosts.",
    },
  ),
];
