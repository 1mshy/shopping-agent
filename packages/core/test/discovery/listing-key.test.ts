// Edge cases of listingKey the corpus area `listing-key` does not carry.
import { describe, expect, test } from 'vitest';
import { listingKey, normaliseWatchInput } from '../../src/index.ts';

describe('listingKey', () => {
  test('without a SKU the key is the watch-intake key of the same link', () => {
    for (const url of [
      'https://SHOP.example/products/x?b=2&a=1&utm_source=n#top',
      'shop.example/products/y',
      'https://shop.example:8443/products/z?variant=1',
    ]) {
      const intake = normaliseWatchInput(url);
      expect(intake.ok).toBe(true);
      if (intake.ok) expect(listingKey({ url, sku: null })).toBe(intake.key);
    }
  });

  test('a port stays in the URL key but not in the store of a SKU key', () => {
    expect(listingKey({ url: 'https://shop.example:8443/products/x', sku: null })).toBe(
      'url:https://shop.example:8443/products/x',
    );
    expect(listingKey({ url: 'https://shop.example:8443/products/x', sku: 'X' })).toBe(
      'sku:shop.example:x',
    );
  });

  test('an IDN host is keyed in punycode', () => {
    expect(listingKey({ url: 'https://bücher.example.de/p/1', sku: 'ISBN-1' })).toBe(
      'sku:xn--bcher-kva.example.de:isbn-1',
    );
  });

  test('login details, other schemes and text are no link', () => {
    for (const url of [
      'https://user:pw@shop.example/products/x',
      'ftp://shop.example/products/x',
      'data:text/plain,x',
      'Bambu Lab P1S',
      '',
      '   ',
    ]) {
      expect(listingKey({ url, sku: 'X1' })).toBeNull();
      expect(listingKey({ url, sku: null })).toBeNull();
    }
  });

  test('an IPv6 host has no store name, so even with a SKU its clean URL is the key', () => {
    expect(listingKey({ url: 'https://[::1]/products/x', sku: 'X1' })).toBe(
      'url:https://[::1]/products/x',
    );
  });

  test('a URL over the intake length limit has no key', () => {
    expect(listingKey({ url: `https://shop.example/${'a'.repeat(1_000)}`, sku: 'X' })).toBeNull();
  });

  test('a very long SKU is kept whole, and two long SKUs differing at the end differ', () => {
    const a = listingKey({ url: 'https://shop.example/p', sku: `${'9'.repeat(10_000)}a` });
    const b = listingKey({ url: 'https://shop.example/p', sku: `${'9'.repeat(10_000)}b` });
    expect(a).not.toBe(b);
    expect(a?.length).toBe('sku:shop.example:'.length + 10_001);
  });

  test('a SKU with a colon cannot be mistaken for another store', () => {
    expect(listingKey({ url: 'https://a.example/p', sku: 'b.example:1' })).toBe(
      'sku:a.example:b.example:1',
    );
    expect(listingKey({ url: 'https://a.example/p', sku: 'b.example:1' })).not.toBe(
      listingKey({ url: 'https://a.example.b.example/p', sku: '1' }),
    );
  });

  test('values that are not strings are no key or no SKU', () => {
    expect(listingKey({ url: 42 as unknown as string, sku: 'X' })).toBeNull();
    expect(listingKey({ url: 'https://shop.example/p', sku: 42 as unknown as string })).toBe(
      'url:https://shop.example/p',
    );
    expect(
      listingKey({ url: 'https://shop.example/p', sku: 'X', marketPrefix: 1 as unknown as string }),
    ).toBeNull();
  });

  test.each(['/', '/e', '/eng', '/en-', '/en-cas', 'en', '/en/ca', '/en_ca', ' /en-ca'])(
    'a market prefix %j is not a locale path',
    (marketPrefix) => {
      expect(listingKey({ url: 'https://shop.example/p', sku: 'X', marketPrefix })).toBeNull();
    },
  );

  test('www. is never part of the store', () => {
    expect(listingKey({ url: 'https://www.shop.example/p', sku: 'X' })).toBe(
      listingKey({ url: 'https://shop.example/q', sku: 'x' }),
    );
  });
});
