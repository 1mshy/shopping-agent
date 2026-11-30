import { describe, expect, it } from 'vitest';
import { homeEvidence } from '../../src/directory/evidence.ts';
import { pageFacts } from '../../src/structured/html.ts';
import { page } from './helpers.ts';

const home = 'https://shop.example/en-ca/';
const footer = `<footer><a href="/en-ca/pages/return-policy">Return &amp; Exchange</a>
  <p>Prepayment only.</p></footer>`;
const signals = (html: string, url = home) =>
  homeEvidence(page(`<html><body>${html}</body></html>`, url), new URL(url))?.storefrontTrust;
const none = { returnPolicy: false, imprint: false, postalAddress: false, prepaymentOnly: false };

it('reads the footer after a long visible menu of links and list items', () => {
  const menu = Array.from(
    { length: 300 },
    (_, i) => `<li><a href="/en-ca/collections/c${i}">Category ${i}</a></li>`,
  ).join('');
  expect(signals(`<nav><ul>${menu}</ul></nav>${footer}`)).toEqual({
    returnPolicy: true,
    imprint: false,
    postalAddress: false,
    prepaymentOnly: true,
  });
});

it('reads the footer of a home with many visible nodes before it', () => {
  const tiles = '<div>Tile</div>'.repeat(7000);
  expect(signals(`<main>${tiles}</main>${footer}`)).toMatchObject({
    returnPolicy: true,
    prepaymentOnly: true,
  });
});

it('does not read a popover, which is hidden until a script or button opens it', () => {
  expect(
    signals(
      '<div popover><a href="/en-ca/policies/refund-policy">Refund policy</a><p>Prepayment only</p></div>',
    ),
  ).toEqual(none);
});

it('judges the same page again for each storefront it is asked about', () => {
  const html = page('<html><body><a href="/en-us/returns">Returns policy</a></body></html>', home);
  expect(homeEvidence(html, new URL(home))?.storefrontTrust?.returnPolicy).toBe(false);
  const us = new URL('https://shop.example/en-us/');
  expect(homeEvidence(html, us)?.storefrontTrust?.returnPolicy).toBe(true);
  expect(homeEvidence(html, new URL(home))?.storefrontTrust?.returnPolicy).toBe(false);
});

// A reassuring fact (returns, imprint, address) read from content a visitor does not see would
// vouch for a store on evidence it does not show, so each of these must read as absent.
describe('content a visitor does not see', () => {
  it.each([
    ['an SVG link', '<svg><a href="/en-ca/policies/refund-policy">Returns policy</a></svg>'],
    ['an SVG address', '<svg><address>12 Maple Street</address></svg>'],
    ['a MathML address', '<math><address>12 Maple Street</address></math>'],
    [
      'HTML inside an SVG description',
      '<svg><desc><a href="/en-ca/legal">Imprint</a></desc></svg>',
    ],
    ['HTML inside an SVG title', '<svg><title><a href="/en-ca/legal">Imprint</a></title></svg>'],
    [
      'an inline style hidden behind a comment',
      '<div style="/**/display:none"><a href="/en-ca/policies/refund-policy">Returns policy</a></div>',
    ],
    [
      'an inline style hidden by a CSS escape',
      '<div style="display:n\\one"><address>12 Maple Street</address></div>',
    ],
    [
      'an inline style hidden by a hex escape',
      '<div style="visibility:\\68 idden"><a href="/en-ca/legal">Imprint</a></div>',
    ],
    ['canvas fallback content', '<canvas><a href="/en-ca/legal">Imprint</a></canvas>'],
    ['video fallback content', '<video><address>12 Maple Street</address></video>'],
    [
      'audio fallback content',
      '<audio><a href="/en-ca/policies/refund-policy">Returns policy</a></audio>',
    ],
    [
      'object fallback content',
      '<object data="/x.swf"><a href="/en-ca/policies/refund-policy">Returns policy</a></object>',
    ],
    ['screen-reader-only text', '<span class="sr-only"><a href="/en-ca/legal">Imprint</a></span>'],
    [
      'visually hidden text',
      '<div class="footer visually-hidden"><address>12 Maple Street</address></div>',
    ],
    [
      'WordPress screen-reader text',
      '<p class="screen-reader-text"><a href="/en-ca/policies/refund-policy">Returns policy</a></p>',
    ],
  ])('ignores %s', (_, html) => {
    expect(signals(html)).toEqual(none);
  });
});

describe('a prepayment-only statement', () => {
  it.each([
    ['in a div', '<div>Prepayment only</div>'],
    [
      'in a span among footer links',
      '<footer><a href="/en-ca/pages/contact">Contact</a><span>Prepayment only.</span></footer>',
    ],
    ['on its own line', '<div>Shipping worldwide<br>Prepayment only</div>'],
    ['in German', '<p>Nur Vorkasse</p>'],
    ['in German, with the payment named', '<div>Zahlung ausschließlich per Vorkasse.</div>'],
    ['in French', '<p>Prépaiement uniquement</p>'],
    ['in French, with an apostrophe', '<p>Paiement d’avance uniquement.</p>'],
  ])('is read %s', (_, html) => {
    expect(signals(html)?.prepaymentOnly).toBe(true);
  });

  it.each([
    ['part of a longer sentence', '<p><b>Prepayment only</b> for a custom order.</p>'],
    ['followed by a condition', '<div>Prepayment only <em>for custom orders</em></div>'],
    ['a block about something else', '<div>Prepayment only for custom orders</div>'],
    ['without "only"', '<p>Zahlung per Vorkasse</p>'],
  ])('is not read from %s', (_, html) => {
    expect(signals(html)?.prepaymentOnly).toBe(false);
  });
});

describe('a postal address', () => {
  it.each([
    ['a North American street', '428 Market Street, Halifax'],
    ['an abbreviated street', '12 Maple St., Halifax'],
    ['a suite and street number', '100-1234 Main Street, Vancouver'],
    ['a numbered avenue', '350 5th Avenue, New York'],
    ['a German street', 'Hauptstraße 12, 10115 Berlin'],
    ['a German street of two words', 'Berliner Str. 4a, 10115 Berlin'],
    ['a street with the number after it', 'Main Street 12'],
    ['a French street', '12 rue de la Paix, 75002 Paris'],
  ])('is read from %s', (_, text) => {
    expect(signals(`<address>${text}</address>`)?.postalAddress).toBe(true);
  });

  it.each([
    ['a phone line', 'Call 1 800 customer st'],
    ['opening hours', 'Open 24 hours a day st'],
    ['a contact line', 'Contact our team'],
  ])('is not read from %s', (_, text) => {
    expect(signals(`<address>${text}</address>`)?.postalAddress).toBe(false);
  });
});

describe('the document base', () => {
  it('ignores a base element inside SVG, as browsers do', () => {
    expect(
      signals(
        '<svg><base href="https://outside.example/"/></svg><a href="/en-ca/legal">Imprint</a>',
      )?.imprint,
    ).toBe(true);
  });

  it('falls back to the page address when the base href is not a URL, as browsers do', () => {
    expect(
      signals('<base href="https://[invalid/"><a href="/en-ca/legal">Imprint</a>')?.imprint,
    ).toBe(true);
  });

  // html.ts walks template content (for JSON-LD), so this fails if its base lookup stops telling
  // the inert template fragment from the document.
  it('ignores a base element inside a template', () => {
    expect(
      signals(
        '<template><base href="https://outside.example/"></template><a href="/en-ca/legal">Imprint</a>',
      )?.imprint,
    ).toBe(true);
  });

  it('finds the document base in linear time behind deep nesting and many base elements', () => {
    // 43,500 elements nested 500 deep (the parse refuses deeper pages) and 21,500 base elements
    // without an href. Measured against the same parse without the storefront inspection, so the
    // bound does not depend on the machine.
    const nest = `${'<span>'.repeat(500)}${'</span>'.repeat(500)}`;
    const text = `<html><body>${nest.repeat(87)}${'<span>'.repeat(500)}${'<base>'.repeat(21_500)}</body></html>`;
    expect(pageFacts(page(text, home)).refused).toBeNull();
    const fastest = (storefront?: URL) => {
      let best = Number.POSITIVE_INFINITY;
      for (let run = 0; run < 3; run++) {
        const start = performance.now();
        pageFacts(page(text, home), storefront);
        best = Math.min(best, performance.now() - start);
      }
      return best;
    };
    const plain = fastest();
    expect(fastest(new URL(home))).toBeLessThan(plain * 8 + 100);
  });
});

describe('the selected market', () => {
  // A path without a locale prefix names no market: it is the store's shared page, linked from
  // every market, so it counts. A path naming another locale does not.
  it('counts a root-path legal page linked from a market storefront', () => {
    expect(signals('<a href="/legal">Imprint</a>')?.imprint).toBe(true);
  });

  it('does not count the legal page of another market', () => {
    expect(signals('<a href="/fr-ca/legal">Imprint</a>')?.imprint).toBe(false);
  });
});
