// A page that would make the HTML parse work out of proportion to its length is refused, by its
// structure, and the refusal is a failed read that says why (S§2.7 page text is data, S§2.10
// unknown is a value). Only paths that predate the bound are used here (`pageFacts`, the readers,
// the ladder), so these tests fail on a parse without it.
import type { PageResult } from '@agentic-dasher/fetch';
import { describe, expect, it } from 'vitest';
import type { ReaderContext } from '../../src/read/contract.ts';
import { readListing } from '../../src/read/ladder.ts';
import { pageFacts } from '../../src/structured/html.ts';
import { jsonLdReader, microdataReader, openGraphReader } from '../../src/structured/index.ts';
import { page, request } from './helpers.ts';

const URL_ = 'https://shop.example.ca/p/widget';
const PRODUCT =
  '<script type="application/ld+json">{"@type":"Product","name":"Widget","offers":{"@type":"Offer","price":"9.99","priceCurrency":"CAD"}}</script>';
const doc = (body: string) =>
  `<!DOCTYPE html><html lang="en"><head><title>Widget</title></head><body>${body}</body></html>`;
const names = (n: number) => Array.from({ length: n }, (_, i) => `a${i}`).join(' ');

/** The three shapes of the review, each with its product block after the hostile part. */
const HOSTILE: Record<string, (n: number) => string> = {
  'nested <div>': (n) => doc(`${'<div>'.repeat(n)}${PRODUCT}`),
  'nested <details><summary>': (n) => doc(`${'<details><summary>'.repeat(n / 2)}${PRODUCT}`),
  'one tag with many attributes': (n) => doc(`<div ${names(n * 10)}>${PRODUCT}</div>`),
};

function context(html: string): ReaderContext {
  const result: PageResult = { outcome: { kind: 'ok', rung: 'http' }, response: page(html, URL_) };
  return { get: async () => result, now: () => 0 };
}

describe('a page past the parse bounds', () => {
  it.each(Object.keys(HOSTILE))(
    '%s is a failed read that says why, never a price',
    async (shape) => {
      const html = (HOSTILE[shape] as (n: number) => string)(600);
      const result = await readListing(request(URL_), [], context(html));
      expect(result).toMatchObject({ kind: 'failed', reason: 'too_much_work', fetch: null });
      expect(result.kind === 'failed' && result.detail).toMatch(/the page was not read: /);
      for (const reader of [jsonLdReader, microdataReader, openGraphReader]) {
        const outcome = reader.read(request(URL_), page(html, URL_));
        expect(outcome).toMatchObject({ kind: 'no_read', reason: 'too_much_work', candidates: [] });
      }
    },
  );

  it.each(Object.keys(HOSTILE))('%s within the bounds is read as before', async (shape) => {
    const html = (HOSTILE[shape] as (n: number) => string)(400);
    const result = await readListing(request(URL_), [], context(html));
    expect(result).toMatchObject({ kind: 'read', read: { method: 'json_ld', sticker: 999 } });
  });

  it.each([
    ['nested <div>', 'nest more than 512 deep'],
    ['nested <details><summary>', 'nest more than 512 deep'],
    ['one tag with many attributes', 'too many attributes'],
  ])('%s says what was refused', (shape, why) => {
    const facts = pageFacts(page((HOSTILE[shape] as (n: number) => string)(600), URL_));
    expect(facts.refused).toContain(why);
    expect(facts.jsonLd).toEqual([]);
  });

  it('repeated <body> tags, whose attributes the parser merges one by one, are refused', () => {
    const html = doc(Array.from({ length: 8000 }, (_, i) => `<body a${i}>`).join(''));
    expect(pageFacts(page(html, URL_)).refused).toContain('too many steps');
  });

  it('a page whose nested properties would each read the same text again is refused', () => {
    const chain = `<div itemscope itemtype="https://schema.org/Product">${'<span itemprop="name">'.repeat(400)}${'<i></i>'.repeat(5000)}</div>`;
    expect(pageFacts(page(doc(chain), URL_)).refused).toContain('property text');
  });
});

// A wide margin against a plain page of the same size parsed in the same run: the refusals above
// are structural, and this checks the structure is found before the expensive part, not after.
describe('the cost of a hostile page', () => {
  const SIZE = 128 * 1024;
  const fill = (unit: (i: number) => string, prefix: string) => {
    let s = prefix;
    for (let i = 0; s.length < SIZE; i++) s += unit(i);
    return s;
  };
  const shapes: Record<string, string> = {
    'nested <div>': fill(() => '<div>', '<!DOCTYPE html><html><body>'),
    'nested <details><summary>': fill(() => '<details><summary>', '<!DOCTYPE html><html><body>'),
    'one tag with many attributes': `${fill((i) => ` a${i.toString(36)}`, '<!DOCTYPE html><html><body><div')}>`,
    'nested <li>': fill(() => '<ul><li>', '<!DOCTYPE html><html><body>'),
    'formatting elements': fill((i) => `<b a${i.toString(36)}>`, '<!DOCTYPE html><html><body>'),
  };
  const plain = fill((i) => `<p class="c${i % 7}">Item ${i} of the catalog</p>`, doc(''));
  const fastest = (html: string) => {
    let best = Number.POSITIVE_INFINITY;
    for (let run = 0; run < 3; run++) {
      const response = page(html, URL_); // a new response each time: pageFacts caches by object
      const start = performance.now();
      pageFacts(response, new URL(URL_));
      best = Math.min(best, performance.now() - start);
    }
    return best;
  };

  it.each(Object.keys(shapes))('%s costs about what a plain page of its size costs', (shape) => {
    const baseline = fastest(plain);
    expect(fastest(shapes[shape] as string)).toBeLessThan(baseline * 5 + 250);
  });
});
