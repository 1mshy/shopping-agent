// A run whose review file holds every shape of `read` that the eval's own code can write: scripted
// shops (shops.ts), the product's readers, the eval's recorder and its reading again. Nothing of a
// `read` is written by hand here; what a shop answers, and which prices a search says it saw, is.
import { buildObservationRecord } from '../../../packages/core/src/index.ts';
import { CookieJars, classifyResponse, fetchPage } from '../../../packages/fetch/src/index.ts';
import { PLATFORM_READERS, readListing } from '../../../packages/sources/src/index.ts';
import { keepPages, type Observed, priceReads, recordAnswers, writePages } from '../lib/pages.ts';
import type { SearchRecord, ShownRow } from '../lib/record.ts';
import { buildReview, type SampleSizes, type SearchReviewFile, sampleOf } from '../lib/review.ts';
import type { SearchQuery } from '../lib/set.ts';
import { html, json, LINKS, pageOf, type Reply, SHOPS, SSD, shops } from './shops.ts';
import { at, record, row } from './synthetic.ts';

const RUN = 'test-run';
const CAD = { country: 'CA', currency: 'CAD', language: 'en' } as const;
/** What a search holds of answers here; one page below is longer. */
const CAP = 100_000;

interface Shop {
  readonly url: string;
  readonly replies: Readonly<Record<string, Reply>>;
  /** In cents, of a price the readers do not give for these answers; left out, they price it. */
  readonly said?: number;
  /** The run says it saw a price, and holds no read of it at all. */
  readonly lost?: true;
}

const at1 = (host: string) => `https://${host}.example/p/1`;
/** One page, and the price a search says it saw there. */
const page = (host: string, reply: Reply, said?: number): Shop => ({
  url: at1(host),
  replies: { [at1(host)]: reply },
  ...(said === undefined ? {} : { said }),
});
const quiet = 'https://quiet-shop.example/products/example-nvme-ssd';
const far = 'https://far-shop.example/products/example-nvme-ssd';
const drive = JSON.parse(SSD) as { variants: { id: number; sku: string; price: number }[] };

/** Each by the shape it is here for. */
const SHAPES: Readonly<Record<string, Shop>> = {
  page: { url: LINKS.page, replies: SHOPS },
  'product data alone': { url: LINKS.shopify, replies: SHOPS },
  'behind a redirect, and not in the visible text': { url: LINKS.moved, replies: SHOPS },
  'two answers': {
    url: `${quiet}?variant=44000000000002`,
    replies: {
      [`${quiet}.js`]: json(SSD),
      [`${quiet}.json`]: json(
        JSON.stringify({
          product: {
            ...drive,
            variants: drive.variants.map((v) => ({
              ...{ id: v.id, price: (v.price / 100).toFixed(2), price_currency: 'CAD' },
            })),
          },
        }),
      ),
    },
  },
  'too far from its id': {
    url: `${far}?variant=44000000000002`,
    replies: {
      [`${far}.js`]: json(
        JSON.stringify({
          ...drive,
          variants: drive.variants.map(({ id, sku, ...v }) => ({
            ...{ id, sku, note: 'x'.repeat(9_000), ...v },
          })),
        }),
        'cart_currency=CAD; path=/',
      ),
    },
  },
  'not given again, its figure there': page(
    'likely',
    html(
      `<meta property="og:price:currency" content="CAD"><p>${'A drive. '.repeat(400)}</p><p data-price="88.00">Now $88.00</p>`,
    ),
    8_800,
  ),
  'not given again, its figure nowhere': page('changed', html(pageOf('149.50')), 9_900),
  'too deep to parse': page('deep', html(`${'<div>'.repeat(2_000)}$42.00`), 4_200),
  'not a text': page('picture', { headers: [['content-type', 'image/png']], body: ['1234'] }, 100),
  'broken off': page('broken', { ...html(pageOf('10.00')), breaks: true }, 1_000),
  'over the cap': page('long', html(`${pageOf('11.00')}<!-- ${'x'.repeat(CAP)} -->`), 1_100),
  'an error page': page('gone', { status: 404, body: ['gone'] }, 1_200),
  'no answer of its shop': { url: at1('silent'), replies: {}, said: 1_300 },
  'no read of it': { ...page('lost', html(pageOf('14.00'))), said: 1_400, lost: true },
};

const query = (productId: string): SearchQuery => ({
  id: `${productId}.ca`,
  productId,
  identityFrom: productId,
  category: 'example',
  split: 'dev',
  market: CAD,
  home: true,
  query: 'Example EX-100',
  identity: {
    brand: 'Example',
    mustHave: { colour: 'black' },
    condition: 'new',
    packQuantity: 1,
  },
  leftOpen: ['colour'],
});

/**
 * One search of those shops, kept in the folder `dir`, and one of another product of which nothing was
 * kept. `made` is the review file as the eval builds it; `exact` says which rows, by their place in
 * `SHAPES`, the engine called exact.
 */
export async function keptRun(
  dir: string,
  exact: (place: number) => boolean = (i) => i % 2 === 0,
): Promise<{
  readonly made: (sizes: SampleSizes) => SearchReviewFile;
  /** The page of each shape. */
  readonly urls: Readonly<Record<string, string>>;
}> {
  const start = Date.parse(at(0));
  let now = start;
  const routes = Object.assign({}, ...Object.values(SHAPES).map((s) => s.replies));
  const { network, asked } = recordAnswers(shops(routes), () => now, CAP);
  const rows: ShownRow[] = [];
  const observed: Observed[] = [];
  const urls: Record<number, string> = {};
  for (const [i, shop] of Object.values(SHAPES).entries()) {
    const id = i + 1;
    const result = await readListing(
      { url: shop.url, market: CAD, store: null, variant: null },
      PLATFORM_READERS,
      {
        now: () => now,
        get: ({ url, rung }) => {
          now += 10;
          return fetchPage(
            { url, rung, deadline: now + 60_000, signal: new AbortController().signal },
            {
              // Of a shop that answers nothing here, nothing was asked while the run recorded.
              network: Object.keys(shop.replies).length === 0 ? shops({}) : network,
              ...{ jars: new CookieJars(), classify: classifyResponse, now: () => now },
            },
          );
        },
      },
    );
    now += 10;
    const observedAt = new Date(now).toISOString();
    const stored =
      result.kind === 'read' ? buildObservationRecord({ ...result.read, observedAt }) : null;
    if (shop.said === undefined && !stored?.ok) throw new Error(`no price at ${shop.url}`);
    const facts =
      shop.said === undefined && stored?.ok
        ? stored.value
        : {
            ...{ currency: 'CAD', sticker: shop.said ?? null, effective: shop.said ?? null },
            ...{ readPath: 'jsonld', rawCandidates: [] },
          };
    const { currency, sticker, effective, readPath, rawCandidates } = facts;
    if (shop.lost === undefined) {
      observed.push({
        ...{ listingId: id, observationId: id, url: shop.url, observedAt },
        ...{ currency, sticker, effective, readPath, rawCandidates },
      });
    }
    urls[id] = shop.url;
    const other = { relation: 'other_model', group: 'substitute' } as const;
    rows.push(
      row(id, new URL(shop.url).hostname, effective, { observedAt, ...(exact(i) ? {} : other) }),
    );
  }
  const [kept, bare] = ['example-p001', 'example-p002'];
  const searches: SearchRecord[] = [
    record({ query: kept, rows, urls, headline: 1 }),
    record({ query: bare }),
  ];
  const key = `${kept}.ca#1`;
  writePages(dir, await keepPages({ runId: RUN, key, market: CAD }, observed, asked), null);
  const queries = [query('example-p001'), query('example-p002')];
  return {
    urls: Object.fromEntries(Object.entries(SHAPES).map(([name, { url }]) => [name, url])),
    made: (sizes) => {
      const sample = sampleOf({ searches, unrecordable: [] }, queries, sizes);
      if (sample === null) throw new Error('no sample');
      return buildReview(sample, priceReads(dir));
    },
  };
}
