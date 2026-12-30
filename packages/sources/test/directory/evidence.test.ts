// The two small XML readers of the store directory: what they take from a sitemap and an OpenSearch
// description, and that their work is in proportion to the text.
import type { PageResponse } from '@agentic-dasher/fetch';
import { describe, expect, it } from 'vitest';
import { homeEvidence, openSearchTemplate, productSitemap } from '../../src/directory/evidence.ts';

const base = new URL('https://shop.example/');
const doc = (text: string): PageResponse => ({
  status: 200,
  finalUrl: base.href,
  headers: {},
  setCookies: [],
  contentType: 'application/xml',
  body: new TextEncoder().encode(text),
  text,
});
const search = (url: string) =>
  openSearchTemplate(doc(`<OpenSearchDescription>${url}</OpenSearchDescription>`), base);

describe('a sitemap', () => {
  it.each([
    ['<urlset><url><loc>\n  https://shop.example/products/kettle \n</loc></url></urlset>', true],
    ['<urlset xmlns="x"><url><loc>/product/kettle</loc></url></urlset>', true],
    [
      '<?xml version="1.0"?>\n<!-- made by x --><sitemapindex><loc>/sitemap_products_1.xml</loc></sitemapindex>',
      true,
    ],
    ['<sitemapindex><loc>/a<!-- c -->/products/b</loc></sitemapindex>', true],
    ['<urlset><loc>/about</loc></urlset>', false],
    ['<urlset><loc>  </loc><loc></loc></urlset>', false],
    ['<urlset><!-- <loc>/products/a</loc> --></urlset>', false],
    ['<urlset><loc>https://elsewhere.example/products/a</loc></urlset>', false],
    ['<urlsets><loc>/products/a</loc></urlset>', null],
    ['<!DOCTYPE x><urlset><loc>/products/a</loc></urlset>', null],
    ['<urlset><loc>/products/a</loc>', null],
    ['', null],
  ])('%s says %s', (text, expected) => {
    expect(productSitemap(doc(text), base)).toBe(expected);
  });
});

describe('an OpenSearch description', () => {
  it.each([
    ['<Url type="text/html" template="/s?q={searchTerms}"/>', '/s?q={searchTerms}'],
    [
      "<Url\n template = '/s?q={searchTerms}&amp;a=1'\n type='text/html' method='get' />",
      '/s?q={searchTerms}&a=1',
    ],
    ['<Url type="text/html"template="/s?q={searchTerms}">', '/s?q={searchTerms}'],
    ['<Url type="a" type="text/html" = "x" template="/s?q={searchTerms}"/>', '/s?q={searchTerms}'],
    [
      '<Url type="application/json" template="/s.json?q={searchTerms}"/><Url type="text/html" template="/s?q={searchTerms}"/>',
      '/s?q={searchTerms}',
    ],
  ])('%s gives %s', (url, expected) => {
    expect(search(url)).toBe(`https://shop.example${expected}`);
  });

  it.each([
    '<Url type="text/html" method="post" template="/s?q={searchTerms}"/>',
    '<Url type="text/html" template="/s?q={query}"/>',
    '<Url type=text/html template="/s?q={searchTerms}"/>',
    '<Urls type="text/html" template="/s?q={searchTerms}"/>',
  ])('%s gives no template', (url) => {
    expect(search(url)).toBeNull();
  });
});

describe('the work is in proportion to the text', () => {
  const N = 3000;
  it.each([
    ['a long address', () => productSitemap(doc(`<urlset><loc>${' '.repeat(N)}</urlset>`), base)],
    ['a long tag', () => search(`<Url ${' '.repeat(N)}`)],
    ['a long word in a tag', () => search(`<Url ${'a'.repeat(N * 50)}>`)],
    ['many comments', () => productSitemap(doc(`<urlset>${'<!--'.repeat(N * 12)}</urlset>`), base)],
  ])('%s', (_, run) => {
    const started = performance.now();
    run();
    expect(performance.now() - started).toBeLessThan(500);
  });

  it('nested addresses on a home page', () => {
    const style = '\\61 '.repeat(60_000);
    const html = `<body>${'<address>'.repeat(75)}<b style="${style}">1 A</b>`;
    const started = performance.now();
    expect(homeEvidence(doc(html), base)?.storefrontTrust?.postalAddress).toBe(false);
    expect(performance.now() - started).toBeLessThan(500);
  });
});
