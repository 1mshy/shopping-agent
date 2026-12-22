// R10: a query is a product's words, or a host name the person wrote.
import { describe, expect, it } from 'vitest';
import { isPlainQuery } from '../../src/chat/query.ts';

describe('isPlainQuery', () => {
  it.each([
    'Sony WH-1000XM5',
    'Wi-Fi 6E router v2.5',
    'Dr. Martens 1460',
    'Star Wars: Outlaws',
    '16:9 monitor',
    'USB-C: cable 2 m',
    'AC/DC shirt',
    'a 1.5TB drive... cheap',
    'S.T.A.L.K.E.R 2',
  ])('takes %s', (query) => {
    expect(isPlainQuery(query, [])).toBe(true);
  });

  it.each([
    'widget site:evil.example',
    'widget evil.example/x',
    'https:/evil.example/x',
    'https://evil.example/x',
    'widget 1:/x',
    'widget ://x',
    'intitle:sony headphones',
    're:Zero figure',
    'node.js book',
    'Sony XM5 bestbuy.ca',
    'widget (evil.example)',
    'widget me@evil.example',
    'widget evil.example. now',
    'widget evil.example./x',
    'widget 商店.中国',
    // Look-alike and invisible characters.
    'widget site：evil',
    'widget si\u200bte\u200b:evil',
    'widget evil．example',
    'widget evil.example／x',
  ])('refuses %s when the person wrote nothing of it', (query) => {
    expect(isPlainQuery(query, ['a widget please'])).toBe(false);
  });

  it('takes a host name the person wrote, in any case, and only that one', () => {
    expect(isPlainQuery('node.js book', ['a book on Node.js, please'])).toBe(true);
    expect(isPlainQuery('Sony XM5 bestbuy.ca', ['is it on bestbuy.ca?'])).toBe(true);
    expect(isPlainQuery('Sony XM5 bestbuy.ca', ['is it on bestbuy.com?'])).toBe(false);
    expect(isPlainQuery('Sony XM5 buy.ca', ['is it on bestbuy.ca?'])).toBe(false);
    expect(isPlainQuery('bestbuy.ca evil.example xm5', ['is it on bestbuy.ca?'])).toBe(false);
  });

  it('refuses a path, a link and an operator even when the person wrote them', () => {
    for (const q of ['widget evil.example/x', 'see https://evil.example/x', 'site:evil.example']) {
      expect(isPlainQuery(q, [q]), q).toBe(false);
    }
  });

  it('reads a long message in linear time', () => {
    const started = performance.now();
    const long = ['a'.repeat(300_000), 'a.'.repeat(150_000), '-'.repeat(300_000)];
    expect(isPlainQuery('widget evil.example', long)).toBe(false);
    expect(performance.now() - started).toBeLessThan(5_000);
  });
});
