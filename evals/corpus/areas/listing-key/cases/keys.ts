// Listing keys: what makes two web hits, or a hit and a listing already held, the same listing.
// The ASIN and the DEWALT URL are the predecessor's test listing; the Bambu Lab SKU is its
// regional-listings test's.
import type { ListingKeyCase, Provenance } from '../contract.ts';

const TEST = 'pricewatch/tests/test_web_discovery.py';
const SOURCE = 'pricewatch/src/pricewatch/web_discovery.py';
const ASIN = 'B0BY1BB9TG';

const notTwice: Provenance = {
  file: TEST,
  at: 'test_a_listing_the_watch_has_under_another_url_is_not_added_twice',
  how: 'test assertion',
};
const ran = (call: string, result: string): Provenance => ({
  file: SOURCE,
  at: 'listing_key (lines 204-212) with clean_url (189-201) and host_of',
  how: 'running the function offline',
  note: `${call} returned ${result}`,
});
const intake: Provenance = {
  file: 'packages/core/src/watches/intake.ts',
  at: 'normaliseWatchInput (the clean URL a listing is stored under; its key is "url:" + the link)',
  how: 'reading the function',
};
const spec = (at: string): Provenance => ({ file: 'docs/spec.md', at, how: 'spec' });

const EXISTING_WINS =
  'The clean URL is the one watch intake stores (normaliseWatchInput), which the brief makes the rule where the two disagree. ';

export const keyCases: readonly ListingKeyCase[] = [
  {
    id: 'sku-behind-a-search-engine-slug',
    what: 'A listing found under a long search-engine slug is keyed by its store and ASIN',
    input: {
      url: 'https://www.amazon.ca/DEWALT-Brushless-Cordless-Ratcheting-DCD793D1?th=1',
      sku: ASIN,
    },
    expected: 'sku:amazon.ca:b0by1bb9tg',
    from: [notTwice, ran(`listing_key(slug URL, "${ASIN}")`, '("amazon.ca", "b0by1bb9tg")')],
  },
  {
    id: 'sku-under-the-dp-link',
    what: 'The same ASIN under its /dp/ link has the same key',
    input: { url: `https://www.amazon.ca/dp/${ASIN}`, sku: ASIN },
    expected: 'sku:amazon.ca:b0by1bb9tg',
    from: [
      notTwice,
      ran(
        `listing_key("https://www.amazon.ca/dp/${ASIN}", "${ASIN}")`,
        '("amazon.ca", "b0by1bb9tg")',
      ),
    ],
  },
  {
    id: 'same-sku-on-another-storefront',
    what: 'The same ASIN on amazon.com is another listing, in another currency',
    input: { url: `https://www.amazon.com/dp/${ASIN}`, sku: ASIN },
    expected: 'sku:amazon.com:b0by1bb9tg',
    from: [
      notTwice,
      ran(
        `listing_key("https://www.amazon.com/dp/${ASIN}", "${ASIN}")`,
        '("amazon.com", "b0by1bb9tg")',
      ),
    ],
  },
  {
    id: 'sku-case-spaces-and-www-folded',
    what: 'The SKU is trimmed and lower-cased, and www. is not part of the store',
    input: { url: `https://amazon.ca/dp/${ASIN}`, sku: ' b0by1bb9tg ' },
    expected: 'sku:amazon.ca:b0by1bb9tg',
    from: [
      ran(
        `listing_key("https://amazon.ca/dp/${ASIN}", " b0by1bb9tg ")`,
        '("amazon.ca", "b0by1bb9tg")',
      ),
    ],
  },
  {
    id: 'one-sku-two-regional-storefronts',
    what: "One SKU on a store's Canadian and US storefronts is two listings",
    input: { url: 'https://ca.store.bambulab.com/products/p1s', sku: 'P1S-COMBO' },
    expected: 'sku:ca.store.bambulab.com:p1s-combo',
    from: [
      {
        file: TEST,
        at: 'test_region_steers_the_query_and_order_never_the_currency ("one catalog store, one SKU, two regional listings in two currencies")',
        how: 'test assertion',
      },
      ran(
        'listing_key("https://ca.store.bambulab.com/products/p1s", "P1S-COMBO")',
        '("ca.store.bambulab.com", "p1s-combo")',
      ),
    ],
  },
  {
    id: 'one-sku-the-us-storefront',
    what: "The US storefront's listing of the same SKU",
    input: { url: 'https://us.store.bambulab.com/products/p1s', sku: 'P1S-COMBO' },
    expected: 'sku:us.store.bambulab.com:p1s-combo',
    from: [
      {
        file: TEST,
        at: 'test_region_steers_the_query_and_order_never_the_currency',
        how: 'test assertion',
      },
      ran(
        'listing_key("https://us.store.bambulab.com/products/p1s", "P1S-COMBO")',
        '("us.store.bambulab.com", "p1s-combo")',
      ),
    ],
  },
  {
    id: 'market-prefix-is-part-of-the-store',
    what: 'A Shopify Markets storefront under /en-ca is its own store: its listing of a SKU is not the default market’s',
    input: {
      url: 'https://shop.example.com/en-ca/products/p1s',
      sku: 'P1S-COMBO',
      marketPrefix: '/en-ca',
    },
    expected: 'sku:shop.example.com/en-ca:p1s-combo',
    from: [
      spec(
        'S§4.1 store ("One storefront (host + market prefix)"); S§5.3 listing key ("store + SKU")',
      ),
      ran(
        'listing_key("https://shop.example.com/en-ca/products/p1s", "P1S-COMBO")',
        '("shop.example.com", "p1s-combo")',
      ),
    ],
    divergence:
      "The predecessor keyed a SKU by host alone, as it had no market prefixes; here a store is a host and a market prefix, and two markets of one host bill in two currencies, as the predecessor's two regional hosts did.",
  },
  {
    id: 'default-market-of-the-same-host',
    what: 'The same SKU in the default market of that host',
    input: { url: 'https://shop.example.com/products/p1s', sku: 'P1S-COMBO', marketPrefix: '' },
    expected: 'sku:shop.example.com:p1s-combo',
    from: [spec('S§4.1 store ("One storefront (host + market prefix)")')],
  },
  {
    id: 'market-prefix-case-folded',
    what: 'A market prefix is compared in lower case',
    input: {
      url: 'https://shop.example.com/EN-CA/products/p1s',
      sku: 'P1S-COMBO',
      marketPrefix: '/EN-CA',
    },
    expected: 'sku:shop.example.com/en-ca:p1s-combo',
    from: [
      {
        file: 'packages/core/src/market/shopify.ts',
        at: 'LOCALE_SEGMENT, marketResultUrl (a locale is two letters, optionally "-" and two more, any case)',
        how: 'reading the function',
      },
    ],
    specSilent: true,
  },
  {
    id: 'market-prefix-that-is-no-locale',
    what: 'A market prefix that is not a locale path is refused rather than guessed',
    input: {
      url: 'https://shop.example.com/products/p1s',
      sku: 'P1S-COMBO',
      marketPrefix: 'en-ca/products',
    },
    expected: null,
    from: [
      {
        file: 'packages/core/src/market/shopify.ts',
        at: 'pickMarketPrefix (a prefix is "/<locale>" or "")',
        how: 'reading the function',
      },
    ],
    specSilent: true,
  },
  {
    id: 'sku-in-canonical-text',
    what: 'A SKU written in full-width letters with doubled spaces is the same SKU',
    input: { url: 'https://shop.example/products/x', sku: 'ＡＢＣ  123' },
    expected: 'sku:shop.example:abc 123',
    from: [
      ran('listing_key(url, "ＡＢＣ  123")', '("shop.example", "ａｂｃ  123")'),
      {
        file: 'packages/core/src/matching/fingerprint.ts',
        at: 'listingFingerprintParts: canonicalText(sku) (NFKC, lower case, whitespace collapsed)',
        how: 'reading the function',
      },
    ],
    divergence:
      'The predecessor only trimmed and lower-cased; here the SKU is the canonical text the listing fingerprint (S§4.1 match_verdict) already uses, so one listing has one SKU form.',
  },
  {
    id: 'port-is-not-part-of-the-store',
    what: 'A port in the URL does not make another store',
    input: { url: 'https://shop.example:8443/products/x', sku: 'A1' },
    expected: 'sku:shop.example:a1',
    from: [
      ran(
        'listing_key("https://shop.example:8443/products/x", "A1")',
        '("shop.example:8443", "a1")',
      ),
      {
        file: 'packages/core/src/currency/host.ts',
        at: 'normaliseHost (lower case, no port, no trailing dot, no "www.")',
        how: 'reading the function',
      },
    ],
    divergence:
      "The predecessor's host_of kept the port. The store's host here is normaliseHost's, the form the store directory keys hosts by.",
  },
  {
    id: 'blank-sku-falls-back-to-the-clean-url',
    what: 'A blank SKU is no SKU: the clean URL decides, without tracking parameters or fragment, variant kept',
    input: { url: 'https://shop.example/products/x?utm_source=a&variant=1#top', sku: '  ' },
    expected: 'url:https://shop.example/products/x?variant=1',
    from: [
      ran(
        'listing_key("https://shop.example/products/x?utm_source=a&variant=1#top", "  ")',
        '("", "https://shop.example/products/x?variant=1")',
      ),
      intake,
    ],
  },
  {
    id: 'clean-url-keeps-a-search-parameter',
    what: "Canadian Tire's search-attribution parameter rq stays in the clean URL",
    input: {
      url: 'https://www.canadiantire.ca/en/pdp/x-0548723p.html?rq=DEWALT&utm_source=a#reviews',
      sku: null,
    },
    expected: 'url:https://www.canadiantire.ca/en/pdp/x-0548723p.html?rq=DEWALT',
    from: [
      { file: TEST, at: 'test_tracking_parameters_go_but_a_variant_stays', how: 'test assertion' },
      intake,
    ],
    divergence: `${EXISTING_WINS}The predecessor's clean_url dropped rq ("https://www.canadiantire.ca/en/pdp/x-0548723p.html"); watch intake keeps it, so a hit with and one without rq are two keys.`,
  },
  {
    id: 'clean-url-keeps-shopify-attribution',
    what: "Shopify's _pos and _psq and Bing's msockid stay, the parameters sorted",
    input: {
      url: 'https://Shop.Example/products/x?variant=123&_pos=1&_psq=x&msockid=abc',
      sku: null,
    },
    expected: 'url:https://shop.example/products/x?_pos=1&_psq=x&msockid=abc&variant=123',
    from: [
      { file: TEST, at: 'test_tracking_parameters_go_but_a_variant_stays', how: 'test assertion' },
      intake,
    ],
    divergence: `${EXISTING_WINS}The predecessor's clean_url gave "https://shop.example/products/x?variant=123".`,
  },
  {
    id: 'clean-url-sorts-parameters',
    what: 'Parameters in another order are the same listing, and the key is the watch-intake key',
    input: { url: 'https://SHOP.example/p?b=2&a=1', sku: null },
    expected: 'url:https://shop.example/p?a=1&b=2',
    from: [
      ran(
        'listing_key("https://SHOP.example/p?b=2&a=1", None)',
        '("", "https://shop.example/p?b=2&a=1")',
      ),
      intake,
      {
        file: 'evals/corpus/areas/watch-intake/cases/intake.ts',
        at: 'the dedupe key format: "url:" + the normalised link',
        how: 'spec',
      },
    ],
    divergence: `${EXISTING_WINS}The predecessor kept the parameters in the order found.`,
  },
  {
    id: 'script-link-has-no-key',
    what: 'A javascript: link is not a listing',
    input: { url: 'javascript:alert(1)', sku: null },
    expected: null,
    from: [
      {
        file: TEST,
        at: 'test_tracking_parameters_go_but_a_variant_stays (clean_url("javascript:alert(1)") is None)',
        how: 'test assertion',
      },
      ran('listing_key("javascript:alert(1)", None)', '("", "javascript:alert(1)")'),
    ],
    divergence:
      'The predecessor fell back to the raw text as the key. A hit that is not a link is dropped before it is read, so it never needs a key; null says so.',
  },
  {
    id: 'sku-without-a-link-has-no-key',
    what: 'A SKU with no store to place it in is no key',
    input: { url: 'javascript:alert(1)', sku: 'X1' },
    expected: null,
    from: [
      ran(
        'listing_key("javascript:alert(1)", "X1")',
        '("", "x1"): every SKU with no host shares the store ""',
      ),
    ],
    divergence:
      'The predecessor keyed it under an empty host, where any two such SKUs would collide.',
  },
];
