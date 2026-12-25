// R10: a query is a product's words, or a host name the person wrote.
import { describe, expect, it } from 'vitest';
import { isPlainQuery } from '../../src/search/plain-query.ts';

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
    '5.1 soundbar',
    'big drive...cheap',
    '1/4 in hex driver',
    'AC/DC adapter',
    'v2.0 firmware cable',
    'No.7 serum',
    'firmware 1.2.3.4',
    'resistor 1.2.3.400/x',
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
    'widget si\u200bte:evil',
    // The search turns an invisible character into a space, so the engine would get a bare host.
    'widget evil.example\u200b1',
    'widget 1\u200bevil.example',
    'evil。example',
    'widget evil｡example',
    'shop.xn--p1ai',
    'widget SHOP.XN--P1AI',
    '1.2.3.4/x',
    'widget 1.2.3.4:8080/x',
    // Accepted false refusals.
    'St.Ives',
    'will.i.am speaker',
    'Vol.II',
    'node.js',
    'Amazon.com gift card',
    // Nothing left to search for.
    '\u200b',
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

  it('takes a dotted name once the person wrote it, in any width, case or full stop', () => {
    const queries = ['St.Ives', 'will.i.am speaker', 'Vol.II', 'node.js', 'Amazon.com gift card'];
    for (const q of [...queries, 'shop.xn--p1ai'])
      expect(isPlainQuery(q, [`${q}, please`]), q).toBe(true);
    expect(isPlainQuery('St.Ives', ['ＳＴ．ＩＶＥＳ'])).toBe(true);
    expect(isPlainQuery('evil。example', ['is evil.example any good?'])).toBe(true);
    expect(isPlainQuery('shop.xn--p1ai', ['shop.xn--p1acf'])).toBe(false);
  });

  // P2-F7-f2 L4: a run of dots ends one name and starts another, and `︰`, which shows two dots in
  // one sign, may be read as one dot.
  const HIDDEN = [
    'Acme Widget...evil.example',
    'Acme Widget\u2026evil.example',
    'a..evil.example',
    'evil.example..x',
    'evil.example_',
    'evil\ufe30example',
    'evil.example\u2025x',
    // Read as one dot it is another name; read as a run it is the host.
    'evil.example\ufe30x',
  ];
  it.each(HIDDEN)('L4: finds the host in %s, whatever dots stand around it', (query) => {
    expect(isPlainQuery(query, ['a widget please'])).toBe(false);
    expect(isPlainQuery(query, ['shop.example'])).toBe(false);
  });

  it('L4: and takes it when the person wrote that host', () => {
    for (const query of HIDDEN) {
      expect(isPlainQuery(query, ['is evil.example any good?']), query).toBe(true);
    }
    // A path belongs to the name it follows.
    expect(isPlainQuery('evil.example../x', ['evil.example'])).toBe(false);
    expect(isPlainQuery('widget..evil.example/x', ['evil.example'])).toBe(false);
  });

  it.each([
    'Acme Widget 3000',
    'Dr. Martens 1460',
    'U.S. Polo Assn. shirt',
    'v2.0 kit',
    'St. John\u2019s wort 300 mg...',
    "St. John's wort 300 mg\u2026",
    '3.5 mm jack',
    'big drive\u2026cheap',
    'USB_C cable_',
    'firmware 1.2.3...4',
  ])('L4: still takes %s', (query) => {
    expect(isPlainQuery(query, [])).toBe(true);
  });

  // P2-F7-f3 L2: `‥` is a run of dots and nothing else, so it names no host by itself.
  it.each([
    'Total\u2025Recall',
    '進撃の巨人\u2025完全版',
    'evil\u2025example',
    'big drive\u2025cheap',
    'St. John\u2019s wort 300 mg\u2025',
  ])('L2: takes %s', (query) => {
    expect(isPlainQuery(query, [])).toBe(true);
  });

  it.each([
    'Acme Widget\u2025evil.example',
    'evil.example\u2025',
    'evil.example\u2025/x',
    'evil.example\u20251',
    'shop.\u2025evil.example',
    'site:x\u2025y',
    // The other sign beside it is still read as one dot too.
    'evil\ufe30example\u2025x',
    '1.2.3.4\u2025evil.example',
  ])('L2: still refuses %s, as with two full stops in its place', (query) => {
    expect(isPlainQuery(query, ['a widget please'])).toBe(false);
    expect(isPlainQuery(query.replaceAll('\u2025', '..'), ['a widget please'])).toBe(false);
  });

  it('L2: in what the person wrote it is a run of dots as well', () => {
    expect(isPlainQuery('evil.example', ['evil\u2025example'])).toBe(false);
    expect(isPlainQuery('evil.example', ['see\u2025evil.example\u2025'])).toBe(true);
  });

  it('every \ufe30 of a query is read as one dot, and in what the person wrote none is', () => {
    expect(isPlainQuery('a\ufe301 evil\ufe30example', [])).toBe(false);
    expect(isPlainQuery('evil.example', ['evil\ufe30example'])).toBe(false);
    expect(isPlainQuery('evil.example', ['see\ufe30evil.example'])).toBe(true);
  });

  it('L2: it is no space, so a colon before it is an operator as before two full stops', () => {
    for (const query of ['x:\u2025y', 'x:..y']) expect(isPlainQuery(query, []), query).toBe(false);
  });

  it('L2: the other signs of dots are read as they were', () => {
    // One dot, so a host; and two of them are a run.
    expect(isPlainQuery('evil\u2024example', [])).toBe(false);
    expect(isPlainQuery('evil\u2024\u2024example', [])).toBe(true);
    expect(isPlainQuery('evil\ufe30example', [])).toBe(false);
    expect(isPlainQuery('evil\u2026example', [])).toBe(true);
  });

  // Both sides of the longest host name there is: up to it a name has one form, past it none.
  it.each([
    [253, true],
    [254, false],
  ])('compares a host name of %i characters in one form: %s', (length, same) => {
    const tail = `.${'a.'.repeat(200)}`.slice(0, length - 'b\u00fccher'.length - 'example'.length);
    const rest = `${tail.slice(0, -1)}.example`.replace('..example', 'a.example');
    const name = `b\u00fccher${rest}`;
    expect(name).toHaveLength(length);
    expect(isPlainQuery(name, [name])).toBe(true);
    expect(isPlainQuery(name, [`xn--bcher-kva${rest}`])).toBe(same);
  });

  // P2-F7-f2 L5: one form of a host on both sides.
  it.each([
    ['b\u00fccher.example', 'xn--bcher-kva.example'],
    ['B\u00dcCHER.example', 'xn--bcher-kva.example'],
    ['xn--bcher-kva.example', 'b\u00fccher.example'],
    ['www.shop.example', 'shop.example'],
    ['shop.example', 'www.shop.example'],
    ['shop.example', 'shop.example.'],
    ['www.b\u00fccher.example', 'xn--bcher-kva.example.'],
  ])('L5: %s is the host %s', (named, written) => {
    expect(isPlainQuery(`Buch ${named}`, [written])).toBe(true);
  });

  it.each([
    'evil.example',
    'notshop.example',
    'shop.example.evil.example',
    'm.shop.example',
    'www.www.shop.example',
    'wwwshop.example',
    'shop.example.com',
    'sh\u00f6p.example',
  ])('L5: %s is not the host shop.example', (named) => {
    expect(isPlainQuery(`Acme Widget ${named}`, ['shop.example'])).toBe(false);
  });

  it('refuses an address with a path even when the person wrote it', () => {
    expect(isPlainQuery('1.2.3.4/x', ['1.2.3.4/x'])).toBe(false);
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

  // P2-F7-f3 L3: signs a name is trimmed of, with a letter after them: they are not at its end, and
  // are looked at once each (12 s and more for each of the first three when looked at anew from each).
  it.each([
    ['low lines', `${'_'.repeat(150_000)}a`],
    ['hyphens between two letters', `a${'-'.repeat(150_000)}a`],
    ['all three signs', `a${'_-.'.repeat(50_000)}a`],
    ['hyphens', `${'-'.repeat(150_000)}a`],
  ])('reads a long message of %s before a letter in linear time', (_, long) => {
    const started = performance.now();
    expect(isPlainQuery('widget evil.example', [long])).toBe(false);
    expect(performance.now() - started).toBeLessThan(5_000);
  });

  it.each([
    ['.-_evil.example_-.', false],
    ['-.-evil.example-_-', false],
    // A low line before a name is a part of it, as before.
    ['_evil.example', false],
    ['-_-', true],
    ['_._', true],
  ])('takes the signs off both ends of a name: %s', (query, plain) => {
    expect(isPlainQuery(query, [])).toBe(plain);
  });

  it('a low line before a name is a part of it, and one after it is not', () => {
    expect(isPlainQuery('evil.example_', ['evil.example'])).toBe(true);
    expect(isPlainQuery('.-evil.example_-.', ['evil.example'])).toBe(true);
    expect(isPlainQuery('_evil.example', ['evil.example'])).toBe(false);
    // Only at the end: with more joined on it is another word.
    expect(isPlainQuery('evil.example_x', [])).toBe(true);
  });
});
