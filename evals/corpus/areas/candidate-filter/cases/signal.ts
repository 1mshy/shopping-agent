// Which result URLs look like one product's page (productSignal) and which hosts never sell
// (deniedHost). The URLs are the predecessor's test URLs, most of them seen live in its 2026-10-15
// evaluation.
import type { CandidateFilterCase } from '../contract.ts';

const TEST = 'pricewatch/tests/test_web_discovery.py';
const SOURCE = 'pricewatch/src/pricewatch/web_discovery.py';
const P1S = 'Bambu Lab P1S Combo';
const DRILL = 'DEWALT DCD793D1';
const SUNLU = 'SUNLU PLA+ 1.75mm 1kg';

const signalTest = {
  file: TEST,
  at: 'test_product_pages_are_kept_and_listing_pages_dropped',
  how: 'test assertion',
} as const;
const deniedTest = {
  file: TEST,
  at: 'test_denylist_drops_hosts_that_do_not_sell',
  how: 'test assertion',
} as const;
const ranSignal = (note: string) =>
  ({
    file: SOURCE,
    at: 'product_signal (lines 228-283)',
    how: 'running the function offline',
    note,
  }) as const;
const ranDenied = (note: string) =>
  ({
    file: SOURCE,
    at: 'denied, DENY_HOSTS, _DENY_SUBDOMAINS (lines 84-131, 219-225)',
    how: 'running the function offline',
    note,
  }) as const;

const denySpec = {
  file: 'docs/spec.md',
  at: 'S§5.3 URL candidate filter (deny list)',
  how: 'spec',
  note: 'The hosts are not in the predecessor’s DENY_HOSTS',
} as const;

type Signal = Extract<CandidateFilterCase, { subject: 'productSignal' }>;
type Denied = Extract<CandidateFilterCase, { subject: 'deniedHost' }>;

const signal = (
  id: string,
  what: string,
  url: string,
  query: string,
  expected: Signal['expected'],
  from: Signal['from'] = [signalTest],
  extra: Pick<Signal, 'divergence' | 'specSilent'> = {},
): Signal => ({
  id,
  what,
  subject: 'productSignal',
  input: { url, query },
  expected,
  from,
  ...extra,
});

const denied = (
  id: string,
  what: string,
  host: string,
  expected: boolean,
  from: Denied['from'] = [deniedTest],
): Denied => ({ id, what, subject: 'deniedHost', input: { host }, expected, from });

export const signalCases: readonly CandidateFilterCase[] = [
  // Product segments
  signal(
    'shopify-products-path',
    "A Shopify store's /products/<handle>",
    'https://ca.store.bambulab.com/products/p1s',
    P1S,
    'path',
  ),
  signal(
    'products-segment-any-case',
    'A product segment written in capitals (/Products/)',
    'https://www.memoryexpress.com/Products/MX00132711',
    P1S,
    'path',
  ),
  signal(
    'amazon-dp-after-a-slug',
    "Amazon's /dp/<ASIN> after a descriptive slug",
    'https://www.amazon.ca/Bambu-Lab-P1S-Combo-Printer/dp/B0DMQ9SKP9',
    P1S,
    'path',
  ),
  signal(
    'canadian-tire-pdp',
    "Canadian Tire's /pdp/ page",
    'https://www.canadiantire.ca/en/pdp/dewalt-dcd793d1-20v-max-compact-brushless-cordless-1-2-in-drill-driver-0548723p.html',
    DRILL,
    'path',
  ),
  signal(
    'product-segment-on-any-host',
    'The signal reads the path alone: a distributor on the deny list still has a product path',
    'https://www.grainger.ca/en/product/V-BRUSHLESS-COMPACT-DD---KIT/p/BLDDCD793D1',
    DRILL,
    'path',
  ),
  signal(
    'item-segment-with-number',
    'An /item/ segment before an id',
    'https://shop.example/en/item/12345',
    P1S,
    'path',
    [ranSignal('product_signal("https://shop.example/en/item/12345", P1S) returned "path"')],
  ),
  signal(
    'product-path-with-trailing-slash',
    'A trailing slash leaves the last segment as it was',
    'https://shop.example/products/p1s/',
    P1S,
    'path',
    [ranSignal('returned "path"')],
  ),
  signal(
    'product-segment-last-is-no-product',
    'A product segment must be followed by the product: /products alone is a listing',
    'https://shop.example/products',
    P1S,
    null,
    [ranSignal('product_signal("https://shop.example/products", P1S) returned None')],
  ),

  // Item numbers
  signal(
    'item-number-in-a-named-path',
    "Canada Computers' /<category>/<item number>/<product slug>.html",
    'https://www.canadacomputers.com/en/fdm-3d-printer/280601/bambu-lab-p1s-combo-3d-printer-bilingual-packaging-pf001-usa001-ca.html',
    P1S,
    'sku',
  ),
  signal(
    'bare-item-number',
    'A bare item number under a category names nothing else, so it stays',
    'https://shop.example/computers/laptops/12345678',
    'Dell XPS 13',
    'sku',
  ),
  signal(
    'item-number-slug-sharing-a-word',
    'An item number before a slug that shares a word with the query',
    'https://www.canadacomputers.com/en/filaments/253225/sunlu-1-75mm-1kg-spool-silk-pla-filament',
    SUNLU,
    'sku',
  ),
  signal(
    'canadian-tire-short-link',
    "Canadian Tire's short /<number>p.html link",
    'https://www.canadiantire.ca/0548723p.html',
    DRILL,
    'sku',
  ),
  signal(
    'number-of-another-thing-funeral-home',
    'A long number in a page about something else is that thing’s id (seen live 2026-10-15)',
    'https://www.echovita.com/ca/funeral-homes/qc/montreal/paperman-sons-41287',
    SUNLU,
    null,
  ),
  signal(
    'number-of-another-thing-two-segments',
    'The name may sit in the segment before the number (fh-14718)',
    'https://www.legacy.com/funeral-homes/quebec/montreal/paperman-sons/fh-14718',
    SUNLU,
    null,
  ),

  // Descriptive slugs
  signal(
    'slug-naming-the-model',
    "A BigCommerce/WooCommerce-style slug that carries the query's model code",
    'https://canucktools.ca/dewalt-dcd793d1-20v-max-brushless-cordless-1-2-in-drill-driver-kit/',
    DRILL,
    'slug',
  ),
  signal(
    'slug-about-another-product',
    'A descriptive slug about something else is not this product’s page',
    'https://canucktools.ca/milwaukee-m18-fuel-hammer-drill-kit/',
    DRILL,
    null,
  ),
  signal(
    'slug-with-a-query',
    'A single-segment slug naming the P1S',
    'https://shop.example/bambu-lab-p1s-combo-3d-printer',
    P1S,
    'slug',
    [ranSignal('product_signal(url, "Bambu Lab P1S Combo") returned "slug"')],
  ),
  signal(
    'slug-without-a-query',
    'With no query a slug names nothing',
    'https://shop.example/bambu-lab-p1s-combo-3d-printer',
    '',
    null,
    [ranSignal('product_signal(url) with the default query "" returned None')],
  ),
  signal(
    'slug-in-another-language',
    'A German slug naming the model code',
    'https://shop.example/bambu-p1s-3d-drucker-kaufen',
    P1S,
    'slug',
    [ranSignal('returned "slug"')],
  ),

  // Listing, search, brand and other pages
  signal(
    'collection-page',
    'A Shopify collection',
    'https://ca.store.bambulab.com/collections/p1-series',
    P1S,
    null,
  ),
  signal('store-home', "A store's home page", 'https://ca.store.bambulab.com/', P1S, null),
  signal('brand-locale-home', "A brand's locale home", 'https://bambulab.com/en-ca', P1S, null),
  signal(
    'download-page',
    'A software download page',
    'https://bambulab.com/en/download/studio',
    P1S,
    null,
  ),
  signal(
    'best-buy-collection',
    "Best Buy's brand collection",
    'https://www.bestbuy.ca/en-ca/collection/bambu-lab/bltb5efbf45d7a60e1c',
    P1S,
    null,
  ),
  signal(
    'amazon-search',
    "Amazon's search page (/s)",
    'https://www.amazon.ca/dewalt/s?k=dewalt',
    DRILL,
    null,
  ),
  signal(
    'amazon-brand-store',
    "Amazon's brand store",
    'https://www.amazon.ca/stores/DEWALT/page/77DC140A-859B-4B6A-B0F9-7BBFE3E52BC8',
    DRILL,
    null,
  ),
  signal(
    'category-page',
    'A category tree',
    'https://www.homedepot.ca/en/home/categories/tools/f/dewalt/ie8-t3n',
    DRILL,
    null,
  ),
  signal('brand-page', 'A brand page', 'https://www.rona.ca/en/brand/dewalt', DRILL, null),
  signal(
    'reviews-under-a-product',
    "A product's reviews tab",
    'https://shop.example/products/thing/reviews',
    P1S,
    null,
  ),
  signal(
    'manual-pdf',
    'A manual as a PDF',
    'https://www.dewalt.com/sites/default/files/manuals/N123456_DCD793.pdf',
    DRILL,
    null,
  ),
  signal(
    'image-file',
    'An image file under a catalogue path',
    'https://shop.example/media/catalog/p1s.jpg',
    P1S,
    null,
    [ranSignal('returned None')],
  ),

  // Articles about the product
  signal(
    'dated-guide',
    'A dated blog post with "guide" in its slug',
    'https://ninjafoodtech.com/2024/01/31/ultimate-guide-ninja-af101-air-fryer-cooking/',
    'Ninja AF101 Air Fryer',
    null,
  ),
  signal(
    'detailed-review',
    'A review article',
    'https://lithiumbatteryzone.com/anker-737-power-bankpowercore-24k-detailed-review/',
    'Anker 737 Power Bank PowerCore 24K',
    null,
  ),
  signal(
    'short-review-slug',
    'A review article with a short slug',
    'https://www.3dtechvalley.com/creality-k1c-review/',
    'Creality K1C',
    null,
  ),
  signal(
    'dated-path-before-a-product-segment',
    'A dated path is a post even with a product segment in it',
    'https://shop.example/2024/05/products/p1s',
    P1S,
    null,
    [ranSignal('returned None')],
  ),
  signal(
    'versus-article',
    'A comparison ("-vs-")',
    'https://shop.example/bambu-lab-p1s-vs-x1c',
    P1S,
    null,
    [ranSignal('returned None')],
  ),
  signal(
    'hands-on-article',
    'A hands-on article',
    'https://shop.example/p1s-hands-on',
    P1S,
    null,
    [
      ranSignal(
        'returned "slug": "hands-on" is in _EDITORIAL_WORDS, but the slug is split on "-" before the lookup, so the entry never matches',
      ),
    ],
    {
      divergence:
        'The predecessor lists "hands-on" as an editorial word, but splits the slug on "-" before looking it up, so the entry is dead and the article passes as a slug. Its list says what was meant: a hands-on article is not a sale page.',
    },
  ),

  // Hosts that never sell
  denied('reddit', 'A forum', 'reddit.com', true),
  denied('reddit-subdomain', 'A host matches its subdomains', 'old.reddit.com', true),
  denied('youtube-mobile', 'Video, mobile host', 'm.youtube.com', true),
  denied('makerworld', 'A maker community', 'makerworld.com', true),
  denied('vendor-wiki', "The documentation side of a vendor's site", 'wiki.bambulab.com', true),
  denied('vendor-support', 'A support sub-domain', 'support.logi.com', true),
  denied(
    'review-site-subdomain',
    'A review site under a sub-domain',
    'powertools.techreviewer.com',
    true,
  ),
  denied('spec-site-www', 'A spec database with www.', 'www.lectura-specs.com', true),
  denied('spec-database', 'A spec database', 'www.techpowerup.com', true),
  denied('affiliate-list', 'An affiliate "best of" list', 'www.bestproductscanada.com', true),
  denied('deal-forum', 'A deal forum quotes other stores’ prices', 'redflagdeals.com', true),
  denied('deal-forum-subdomain', 'A deal forum’s forums host', 'forums.redflagdeals.com', true),
  denied(
    'price-comparison',
    'A price comparison quotes other stores’ prices (kept as a candidate in the German answers of 2026-12-22)',
    'www.idealo.de',
    true,
    [denySpec],
  ),
  denied(
    'price-comparison-read-as-a-store',
    'A price comparison (read as a store in both German searches of the live check of 2026-12-22)',
    'geizhals.de',
    true,
    [denySpec],
  ),
  denied(
    'search-engine-shopping-pages',
    'A search engine’s shopping pages quote other stores’ prices',
    'shopping.yahoo.com',
    true,
    [denySpec],
  ),
  denied(
    'search-engine-redirect',
    'The host of a search engine’s redirect links is not the store they lead to',
    'r.search.yahoo.com',
    true,
    [denySpec],
  ),
  denied(
    'test-magazine',
    'A test magazine has no buy box (kept as a candidate in the German answers of 2026-12-22)',
    'www.chip.de',
    true,
    [denySpec],
  ),
  denied('regional-storefront', 'A regional storefront sells', 'ca.store.bambulab.com', false),
  denied('store-subdomain', 'A store sub-domain sells', 'store.sunlu.com', false),
  denied('amazon', 'A retailer', 'amazon.ca', false),
  denied('small-shop', 'A small shop', 'canucktools.ca', false),
  denied('suffix-is-not-a-match', 'box.com is not a sub-domain of x.com', 'box.com', false),
  denied(
    'distributor',
    'A business-to-business distributor (prices on account)',
    'grainger.ca',
    true,
    [
      {
        file: TEST,
        at: 'test_unreadable_and_unsearchable_stores_are_filed_with_their_reason (comment: "business-to-business distributor (DENY_HOSTS since 2026-10-19)")',
        how: 'reading the function',
      },
      ranDenied('denied("grainger.ca") returned True'),
    ],
  ),
  denied('shop-app', "Shopify's Shop app, a front for other stores", 'shop.app', true, [
    ranDenied('denied("shop.app") returned True'),
  ]),
  denied('same-day-front', 'A same-day delivery front of a store', 'sameday.costco.ca', true, [
    ranDenied('denied("sameday.costco.ca") returned True'),
  ]),
  denied('www-and-capitals', 'www. and capitals do not hide a host', 'WWW.Reddit.COM', true, [
    ranDenied('denied("WWW.Reddit.COM") returned True'),
  ]),
  denied('news-subdomain', 'A news sub-domain', 'news.example.com', true, [
    ranDenied('denied("news.example.com") returned True'),
  ]),
  denied('help-subdomain', 'A help sub-domain', 'help.shop.example', true, [
    ranDenied('denied("help.shop.example") returned True'),
  ]),
  denied(
    'two-label-host-is-no-subdomain',
    'A sub-domain word as the name of a two-label host is the site itself',
    'blog.example',
    false,
    [ranDenied('denied("blog.example") returned False')],
  ),
  denied(
    'denied-name-inside-another-host',
    'A denied name inside another registrable domain is not that host',
    'store.reddit.com.evil.example',
    false,
    [ranDenied('denied("store.reddit.com.evil.example") returned False')],
  ),
  denied(
    'denied-name-as-prefix',
    'A longer name that starts with a denied one',
    'redditx.com',
    false,
    [ranDenied('denied("redditx.com") returned False')],
  ),
];
