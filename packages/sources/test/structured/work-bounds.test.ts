// The work one page can cause is bounded (S§2.7), and a page past a bound is not read: never a
// price from the part that was. Only paths that predate the bounds are used here.
import type { PageResult } from '@agentic-dasher/fetch';
import { describe, expect, it } from 'vitest';
import type { ReaderContext } from '../../src/read/contract.ts';
import { readListing } from '../../src/read/ladder.ts';
import { pageFacts } from '../../src/structured/html.ts';
import {
  jsonLdReader,
  LIMITS,
  microdataReader,
  openGraphReader,
} from '../../src/structured/index.ts';
import { samePage, within } from '../../src/structured/urls.ts';
import { expectRead, ldPage, page, request } from './helpers.ts';

const URL_ = 'https://shop.example.ca/p/widget';
const READERS = [jsonLdReader, microdataReader, openGraphReader];
const offer = (price: string, extra: object = {}) => ({
  '@type': 'Offer',
  price,
  priceCurrency: 'CAD',
  ...extra,
});
const many = <T>(n: number, make: (i: number) => T): T[] =>
  Array.from({ length: n }, (_, i) => make(i));
const refs = (id: string, n: number) => many(n, (i) => ({ '@id': `#${id}${i}` }));
const read = (html: string, url = URL_) => jsonLdReader.read(request(url), page(html, URL_));

function context(html: string): ReaderContext {
  const result: PageResult = { outcome: { kind: 'ok', rung: 'http' }, response: page(html, URL_) };
  return { get: async () => result, now: () => 0 };
}

/** Products, aggregate offers and offers that name each other by @id, n of each. */
const graph = (n: number) => ({
  '@graph': [
    { '@type': 'ProductGroup', name: 'Widget', hasVariant: refs('v', n) },
    ...many(n, (i) => ({
      '@type': 'Product',
      '@id': `#v${i}`,
      sku: `S${i}`,
      offers: refs('a', n),
    })),
    ...many(n, (i) => ({ '@type': 'AggregateOffer', '@id': `#a${i}`, offers: refs('o', n) })),
    ...many(n, (i) => offer('9.99', { '@id': `#o${i}` })),
  ],
});

const refused = { kind: 'no_read', reason: 'too_much_work', candidates: [] };

describe('the budget of one read', () => {
  it('references that multiply past it are a failed read that says why', () => {
    const outcome = read(ldPage(graph(120)));
    expect(outcome).toMatchObject(refused);
    expect(outcome.kind === 'no_read' && outcome.detail).toContain(
      'the page was not read: its product data takes too many steps to read',
    );
    // The same shape, small, is read as before.
    expect(expectRead(read(ldPage(graph(3)), `${URL_}?sku=S1`)).sticker).toBe(999);
  });

  it('a page JSON-LD was refused for gives no price from its tags either', async () => {
    const tags =
      '<meta property="product:price:amount" content="5.00"><meta property="product:price:currency" content="CAD">';
    const item =
      '<div itemscope itemtype="https://schema.org/Product"><div itemprop="offers" itemscope itemtype="https://schema.org/Offer"><b itemprop="price">5.00</b><meta itemprop="priceCurrency" content="CAD"></div></div>';
    const html = (n: number) =>
      ldPage(graph(n)).replace('</head>', `${tags}</head>`).replace('</body>', `${item}</body>`);
    const failed = await readListing(request(URL_), [], context(html(120)));
    expect(failed).toMatchObject({ kind: 'failed', reason: 'too_much_work', fetch: null });
    const response = page(html(120), URL_);
    for (const reader of READERS)
      expect(reader.read(request(URL_), response)).toMatchObject(refused);
    // On its own page each of the two still answers.
    const alone = page(html(0).replace(/<script.*<\/script>/, ''), URL_);
    expect(expectRead(microdataReader.read(request(URL_), alone)).sticker).toBe(500);
    expect(expectRead(openGraphReader.read(request(URL_), alone)).sticker).toBe(500);
  });

  it('a page microdata was refused for gives no price from its meta tags, but one from its JSON-LD', async () => {
    const tags =
      '<meta property="product:price:amount" content="5.00"><meta property="product:price:currency" content="CAD">';
    const items = '<div itemscope></div>'.repeat(LIMITS.microdataItems + 1);
    const html = `<html><head>${tags}</head><body>${items}</body></html>`;
    expect(await readListing(request(URL_), [], context(html))).toMatchObject({
      kind: 'failed',
      reason: 'too_much_work',
    });
    const good = ldPage({ '@type': 'Product', name: 'Widget', offers: offer('9.99') });
    const both = good.replace('</head>', `${tags}</head>`).replace('</body>', `${items}</body>`);
    expect(await readListing(request(URL_), [], context(both))).toMatchObject({
      kind: 'read',
      read: { sticker: 999 },
    });
  });

  it('a value many nodes name is charged for each of them', () => {
    const html = ldPage({
      '@graph': [
        {
          '@type': 'Product',
          name: 'Widget',
          offers: many(2000, (i) =>
            offer(`${i + 1}.00`, { sku: `S${i}`, itemOffered: { '@id': '#i' } }),
          ),
        },
        { '@type': 'Thing', '@id': '#i', sku: many(200, (i) => `${'A'.repeat(1000)}${i}`) },
      ],
    });
    const started = performance.now();
    expect(read(html)).toMatchObject(refused);
    expect(performance.now() - started).toBeLessThan(2000);
  });

  it("a seller's address is charged for what comparing it costs, for each offer", () => {
    const html = (length: number) =>
      ldPage({
        '@graph': [
          {
            '@type': 'Product',
            name: 'Widget',
            offers: many(8, (i) => offer('9.99', { sku: `S${i}`, seller: { '@id': '#s' } })),
          },
          { '@type': 'Thing', '@id': '#s', url: 'é'.repeat(length) },
        ],
      });
    expect(expectRead(read(html(1000))).sticker).toBe(999);
    expect(read(html(200_000))).toMatchObject(refused);
  });
});

describe('no list of a product is cut', () => {
  it('the cheapest of 1,500 offers is taken wherever it stands', () => {
    const offers = many(1500, (i) =>
      offer(i === 1400 ? '5.00' : `${100 + i}.00`, { sku: `S${i}`, availability: 'InStock' }),
    );
    const outcome = expectRead(read(ldPage({ '@type': 'Product', name: 'Widget', offers })));
    expect(outcome.sticker).toBe(500);
    expect(outcome.variants?.chosen?.key).toBe('sku:S1400');
  });

  it('the variant asked for is found wherever it stands', () => {
    const hasVariant = many(900, (i) => ({
      '@type': 'Product',
      name: `Widget ${i}`,
      sku: `S${i}`,
      offers: offer(`${100 + i}.00`),
    }));
    const outcome = jsonLdReader.read(
      request(URL_, { sku: 'S850' }),
      page(ldPage({ '@type': 'ProductGroup', name: 'Widget', hasVariant }), URL_),
    );
    expect(expectRead(outcome).sticker).toBe(95_000);
  });

  it('a second price is seen wherever it stands', () => {
    const price = [...many(30, () => '9.99'), '4.99'];
    expect(
      read(ldPage({ '@type': 'Product', name: 'Widget', offers: { ...offer('0'), price } })),
    ).toMatchObject({ kind: 'no_read', reason: 'multiple_prices' });
    const tags = price
      .concat(many(40, () => '9.99'))
      .reverse()
      .map((p) => `<meta property="product:price:amount" content="${p}">`)
      .join('');
    const html = `<html><head>${tags}<meta property="product:price:currency" content="CAD"></head></html>`;
    expect(openGraphReader.read(request(URL_), page(html, URL_))).toMatchObject({
      kind: 'no_read',
      reason: 'multiple_prices',
    });
  });
});

describe('a count past its cap refuses the page', () => {
  const good = { '@type': 'Product', name: 'Widget', offers: offer('9.99') };

  it('JSON-LD values, over all blocks', () => {
    const filler = JSON.stringify(many(160_000, () => 1));
    expect(read(ldPage(good, filler, filler))).toMatchObject(refused);
    expect(expectRead(read(ldPage(good, filler))).sticker).toBe(999);
  });

  it('JSON-LD blocks: a page of very many small ones is read', () => {
    const thing = { '@type': 'Thing', name: 'x' };
    const blocks = (n: number) => read(ldPage(...many(n, () => thing), good));
    expect(expectRead(blocks(LIMITS.jsonLdBlocks - 1)).sticker).toBe(999);
    expect(blocks(LIMITS.jsonLdBlocks)).toMatchObject(refused);
  });

  it('JSON-LD nesting', () => {
    const deep = `${'['.repeat(70)}${']'.repeat(70)}`;
    expect(read(ldPage(good, deep))).toMatchObject(refused);
  });

  it('microdata property values', () => {
    const names = (n: number) => many(n, (i) => `p${i}`).join(' ');
    const item = (n: number) =>
      page(
        `<div itemscope itemtype="https://schema.org/Product"><b itemprop="${names(n)}">x</b><b itemprop="price">9.99</b></div>`,
        URL_,
      );
    expect(microdataReader.read(request(URL_), item(100_001))).toMatchObject(refused);
    expect(microdataReader.read(request(URL_), item(1000)).kind).toBe('read');
  });

  it('elements, their attributes and texts', () => {
    const html = (n: number) => ldPage(good).replace('</body>', `${'<i a>x</i>'.repeat(n)}</body>`);
    expect(pageFacts(page(html(170_000), URL_)).refused).toBe(
      'the page was not read: it has too many elements',
    );
    for (const reader of READERS)
      expect(reader.read(request(URL_), page(html(170_000), URL_))).toMatchObject(refused);
    expect(expectRead(read(html(1000))).sticker).toBe(999);
  });
});

describe('microdata items under several names', () => {
  const nested = (levels: number) =>
    `<div itemscope itemtype="https://schema.org/Product"><b itemprop="name">Widget</b><div itemprop="offers" itemscope itemtype="https://schema.org/Offer"><b itemprop="price">9.99</b><meta itemprop="priceCurrency" content="CAD"></div>${'<div itemprop="isRelatedTo isSimilarTo about" itemscope>'.repeat(levels)}${'</div>'.repeat(levels)}</div>`;

  it('are read once, however deep they nest', () => {
    const started = performance.now();
    for (const levels of [2, 12, 400]) {
      const outcome = microdataReader.read(request(URL_), page(nested(levels), URL_));
      expect(expectRead(outcome).sticker).toBe(999);
    }
    expect(performance.now() - started).toBeLessThan(2000);
  });

  it('are a value of each name', () => {
    const html =
      '<div itemscope itemtype="https://schema.org/ProductGroup"><div itemprop="hasVariant isRelatedTo hasVariant" itemscope itemtype="https://schema.org/Product"><b itemprop="sku mpn">S1</b><div itemprop="offers" itemscope itemtype="https://schema.org/Offer"><b itemprop="price">9.99</b><meta itemprop="priceCurrency" content="CAD"></div></div></div>';
    const outcome = expectRead(microdataReader.read(request(URL_), page(html, URL_)));
    expect(outcome).toMatchObject({ sticker: 999, identifiers: { sku: 'S1', mpn: 'S1' } });
  });
});

it('a name written twice in one itemprop gives its value once', () => {
  const html = (names: (name: string) => string) =>
    `<div itemscope itemtype="https://schema.org/Product"><b itemprop="name">Widget</b><b itemprop="${names('sku')}">S1</b><div itemprop="${names('offers')}" itemscope itemtype="https://schema.org/Offer"><b itemprop="${names('price')}">9.99</b><meta itemprop="priceCurrency" content="CAD"></div></div>`;
  for (const names of [(n: string) => n, (n: string) => `${n} ${n}`]) {
    const at = page(html(names), URL_);
    const outcome = expectRead(microdataReader.read(request(URL_), at));
    expect(outcome).toMatchObject({ sticker: 999, identifiers: { sku: 'S1' } });
    expect(microdataReader.read(request(URL_, { sku: 'S1' }), at).kind).toBe('read');
  }
});

describe('text and URLs', () => {
  it('an element with very many children costs what is read of it', () => {
    const chain = `<div itemscope itemtype="https://schema.org/Product">${'<span itemprop="name">'.repeat(90)}Widget${'<i></i>'.repeat(60_000)}</div>`;
    const started = performance.now();
    const facts = pageFacts(page(chain, URL_));
    expect(performance.now() - started).toBeLessThan(2000);
    expect(facts.items[0]?.props.name).toHaveLength(90);
    expect(facts.items[0]?.props.name?.[0]).toBe('Widget');
  });

  it('a display text is cleaned to its length, whatever is around it', () => {
    const name = `${' '.repeat(9000)}Mug &amp; ${'\n '.repeat(9000)}Bowl ${'&amp;'.repeat(3000)}`;
    const outcome = expectRead(read(ldPage({ '@type': 'Product', name, offers: offer('9.99') })));
    expect(outcome.title).toBe(`Mug & Bowl ${'&'.repeat(489)}`);
  });

  it('a path is compared without its trailing slashes, however many', () => {
    const a = new URL('https://shop.example.ca/p/widget');
    expect(samePage(a, `https://www.shop.example.ca/p/widget${'/'.repeat(3000)}`)).toBe(true);
    expect(samePage(a, `https://shop.example.ca/p/widget${'/'.repeat(3000)}x`)).toBe(false);
    expect(samePage(new URL('https://a.example'), 'https://a.example///')).toBe(true);
  });

  it('a URL is within another when each of its parameters is', () => {
    const at = (q: string) => new URL(`${URL_}${q}`);
    expect(within(at('?a=1&a=2'), at('?a=2&b=3&a=1'))).toBe(true);
    expect(within(at('?a=1'), at('?a=2'))).toBe(false);
    expect(within(at('?a=1&c=1'), at('?a=1'))).toBe(false);
  });

  it('a form is a currency switch only when what it submits is a short URL', () => {
    const form = (value: string, action = '/switch') =>
      `<form action="${action}"><input type="hidden" name="back" value="${value}"><select name="cur"><option>CAD<option>USD</select></form>`;
    const choices = (html: string) => pageFacts(page(html, URL_)).switchChoices;
    expect(choices(form('/p/widget')).map((c) => c.query?.[1])).toEqual([
      ['cur', 'CAD'],
      ['cur', 'USD'],
    ]);
    expect(choices(form('x'.repeat(2100)))).toEqual([]);
    expect(choices(form('', `/${'x'.repeat(2100)}`))).toEqual([]);
  });

  it('a link is a currency switch by a parameter of its own, whatever stands before it', () => {
    const choices = (href: string) =>
      pageFacts(page(`<a href="${href}">x</a>`, URL_)).switchChoices.length;
    expect(choices('/p?a?b=CAD')).toBe(1);
    expect(choices(`/p${'?'.repeat(2000)}cur=CAD`)).toBe(1);
    expect(choices(`/p${'?'.repeat(2000)}cur=cad`)).toBe(0);
  });
});

it('LIMITS still names the caps a reader keeps to', () => {
  expect(LIMITS).toEqual({ jsonLdBlocks: 1000, microdataItems: 5000, candidatesPerMethod: 20 });
});
