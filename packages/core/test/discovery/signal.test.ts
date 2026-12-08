// Edge cases of productSignal and deniedHost the corpus area `candidate-filter` does not carry.
import { describe, expect, test } from 'vitest';
import { DENY_HOSTS, DENY_SUBDOMAINS, deniedHost, productSignal } from '../../src/index.ts';

const P1S = 'Bambu Lab P1S Combo';

describe('productSignal', () => {
  test.each([
    ['ftp', 'ftp://shop.example/products/p1s'],
    ['javascript', 'javascript:alert("/products/p1s")'],
    ['data', 'data:text/plain,/products/p1s'],
    ['not a URL', 'products/p1s'],
    ['empty', ''],
  ])('reads only http(s) URLs: %s', (_name, url) => {
    expect(productSignal(url, P1S)).toBeNull();
  });

  test('a value that is not a string is no URL', () => {
    expect(productSignal(42 as unknown as string, P1S)).toBeNull();
    expect(
      productSignal('https://shop.example/bambu-lab-p1s-combo', 7 as unknown as string),
    ).toBeNull();
  });

  test('the query and fragment are not the path', () => {
    expect(productSignal('https://shop.example/?q=/products/p1s#/products/p1s', P1S)).toBeNull();
    expect(productSignal('https://shop.example/products/p1s?view=reviews#reviews', P1S)).toBe(
      'path',
    );
  });

  test('a percent-encoded slug is read as its words', () => {
    expect(
      productSignal(
        'https://shop.example/bambu-lab-p1s-combo-3d-drucker-f%C3%BCr-anf%C3%A4nger',
        P1S,
      ),
    ).toBe('slug');
    expect(productSignal('https://shop.example/%E0%A4%A/p1s', P1S)).toBeNull();
  });

  test('an encoded slash does not make a product segment', () => {
    expect(productSignal('https://shop.example/x%2Fproducts%2Fp1s', P1S)).toBeNull();
    expect(productSignal('https://shop.example/x/products/p1s', P1S)).toBe('path');
  });

  test('a very long path is read without trouble', () => {
    const long = `https://shop.example/${'bambu-lab-p1s-'.repeat(5_000)}combo`;
    expect(productSignal(long, P1S)).toBe('slug');
    const deep = `https://shop.example/${'a/'.repeat(5_000)}products/p1s`;
    expect(productSignal(deep, P1S)).toBe('path');
  });

  test('a query of noise words only names nothing', () => {
    expect(
      productSignal('https://shop.example/the-new-printer-kit', 'the new printer kit'),
    ).toBeNull();
  });

  test('two shared words name the product when it has no model code', () => {
    expect(
      productSignal(
        'https://shop.example/ninja-creami-deluxe-ice-cream-maker',
        'Ninja Creami Deluxe',
      ),
    ).toBe('slug');
    expect(
      productSignal('https://shop.example/ninja-air-fryer-max', 'Ninja Creami Deluxe'),
    ).toBeNull();
  });

  test('upper-case segments and extensions', () => {
    expect(productSignal('https://shop.example/P/12345', P1S)).toBe('path');
    expect(productSignal('https://shop.example/files/Manual.PDF', P1S)).toBeNull();
  });
});

describe('deniedHost', () => {
  test('a host that is not a host name is not denied (it is not a link either)', () => {
    expect(deniedHost('')).toBe(false);
    expect(deniedHost('[::1]')).toBe(false);
    expect(deniedHost('reddit..com')).toBe(false);
    expect(deniedHost(42 as unknown as string)).toBe(false);
  });

  test('a port and a trailing dot do not hide a denied host', () => {
    expect(deniedHost('www.reddit.com:443')).toBe(true);
    expect(deniedHost('reddit.com.')).toBe(true);
  });

  test('a denied name as a sub-domain of another site is that site', () => {
    expect(deniedHost('reddit.com.shop.example')).toBe(false);
    expect(deniedHost('youtube.shop.example')).toBe(false);
  });

  test('a sub-domain word deeper than the first label is not denied', () => {
    expect(deniedHost('shop.blog.example.com')).toBe(false);
  });

  test('the lists are lower-case host names with no duplicate', () => {
    for (const list of [DENY_HOSTS, DENY_SUBDOMAINS]) {
      expect(new Set(list).size).toBe(list.length);
      for (const h of list) expect(h).toMatch(/^[a-z0-9][a-z0-9.-]*[a-z0-9]$/);
    }
    for (const h of DENY_HOSTS) expect(deniedHost(h)).toBe(true);
  });
});
