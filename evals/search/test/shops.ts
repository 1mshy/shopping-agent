// Scripted shops for the tests of what a search keeps: a network that answers by address and reaches
// nothing. Hosts, products and prices are invented but where a recorded fixture is named.
import type { ExchangeContext, HttpNetwork } from '../../../packages/fetch/src/index.ts';
import { product, searchReply } from '../../../packages/sources/test/catalog/fixtures.ts';
import { fixture } from '../../../packages/sources/test/platform/fake.ts';

export interface Reply {
  readonly status?: number;
  readonly headers?: readonly (readonly [string, string])[];
  /** In as many chunks as given. */
  readonly body?: readonly (string | Uint8Array)[];
  readonly location?: string;
  /** Breaks after the chunks. */
  readonly breaks?: true;
}

export const json = (body: string, ...cookies: string[]): Reply => ({
  headers: [
    ['content-type', 'application/json; charset=utf-8'],
    ...cookies.map((c) => ['set-cookie', c] as const),
  ],
  body: [body],
});
export const html = (body: string): Reply => ({
  headers: [['content-type', 'text/html; charset=utf-8']],
  body: [body],
});

export const SSD = fixture('shopify/ssd-capacity.js.json');
export const SESSION = 'session-secret-0001';
export const LINKS = {
  shopify: 'https://ssd-shop.example/products/example-nvme-ssd?variant=44000000000002',
  page: 'https://pages-shop.example/item/example-nvme-ssd',
  moved: 'https://moved-shop.example/item/example-nvme-ssd',
} as const;
export const MOVED_TO = 'https://www.moved-shop.example/item/example-nvme-ssd';

/** A page whose JSON-LD, and whose visible text if `shown` is given, state a price. */
export const pageOf = (price: string, shown: string | null = `C$${price}`) =>
  `<!DOCTYPE html><html lang="en-CA"><head><title>Example NVMe SSD</title>
<script type="application/ld+json">{"@context":"https://schema.org","@type":"Product","name":"Example NVMe SSD 2TB","sku":"P-2T","offers":{"@type":"Offer","price":"${price}","priceCurrency":"CAD","availability":"https://schema.org/InStock"}}</script>
</head><body><h1>Example NVMe SSD 2TB</h1><p>A fast drive for a small computer, with five years of warranty.</p>${shown === null ? '' : `<p>Our price <b>${shown}</b></p>`}<p>Bundle with a case C$189.00</p></body></html>`;

/** Three shops: a Shopify store, a page, and a page behind a redirect. */
export const SHOPS: Readonly<Record<string, Reply>> = {
  'https://ssd-shop.example/products/example-nvme-ssd.js': json(
    SSD,
    'cart_currency=CAD; path=/',
    `_shopify_s=${SESSION}; path=/`,
  ),
  [LINKS.page]: html(pageOf('149.50')),
  [LINKS.moved]: { status: 301, location: MOVED_TO },
  [MOVED_TO]: html(pageOf('151.25', null)),
};

export const CATALOG_MARK = 'catalog-only-words';
const CATALOG = searchReply(
  Object.values(LINKS).map((url, i) =>
    product(`c${i}`, `Example NVMe SSD 2TB ${CATALOG_MARK}`, [
      { url, amount: 15999, seller: { name: `Shop ${i}`, domain: new URL(url).hostname } },
    ]),
  ),
);

/**
 * Answers by address; an address it does not know is a 404. `log` tells, by host,
 * what was asked of it and how far each body was read.
 */
export function shops(
  routes: Readonly<Record<string, Reply>> = SHOPS,
  catalog: string = CATALOG,
): HttpNetwork & { readonly log: string[]; readonly contexts: ExchangeContext[] } {
  const log: string[] = [];
  const contexts: ExchangeContext[] = [];
  return {
    log,
    contexts,
    open(context) {
      contexts.push(context);
      return {
        lookup: async (host) => {
          log.push(`${host} lookup`);
          return ['93.184.215.14'];
        },
        async exchange(address, port, url) {
          const { hostname } = new URL(url);
          const say = (what: string) => void log.push(`${hostname} ${what}`);
          say(`exchange ${address} ${port} ${url}`);
          const asked = context.globalCatalogSearch !== undefined;
          const reply = asked ? json(catalog) : (routes[url] ?? { status: 404, body: ['gone'] });
          const parts = (reply.body ?? []).map((part) =>
            typeof part === 'string' ? new TextEncoder().encode(part) : part,
          );
          async function* body() {
            try {
              for (const part of parts) {
                say(`chunk ${part.byteLength}`);
                yield part;
              }
              if (reply.breaks) throw Object.assign(new Error('reset'), { code: 'ECONNRESET' });
            } finally {
              say('released');
            }
          }
          return {
            status: reply.status ?? 200,
            headers: reply.headers ?? [],
            location: reply.location,
            contentLength: null,
            body: reply.body === undefined ? null : body(),
            discard: () => say('discard'),
          };
        },
      };
    },
  };
}
