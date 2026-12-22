// Edge cases of the candidate filter the corpus area `candidate-filter` does not carry: hostile
// and malformed links, ports, IDN hosts, very long input, limits and determinism.
import { describe, expect, test } from 'vitest';
import {
  CANDIDATE_HOSTS,
  CANDIDATE_LINKS_PER_HOST,
  type CandidateInput,
  type CandidatePick,
  normaliseWatchInput,
  pickCandidates,
  type SearchHit,
  type UserMarket,
} from '../../src/index.ts';

const CANADA: UserMarket = { country: 'CA', currency: 'CAD' };
const hit = (url: string): SearchHit => ({ url, title: '', snippet: '', engine: 'brave' });
const pick = (urls: readonly string[], extra: Partial<CandidateInput> = {}): CandidatePick =>
  pickCandidates({ hits: urls.map(hit), query: 'Bambu Lab P1S Combo', market: CANADA, ...extra });
const reasons = (p: CandidatePick) => p.dropped.map((d) => d.reason);

describe('pickCandidates', () => {
  test('an empty search reads nothing and drops nothing', () => {
    expect(pick([])).toEqual({ stores: [], dropped: [] });
  });

  test('the limits are the spec’s', () => {
    expect(CANDIDATE_HOSTS).toBe(25);
    expect(CANDIDATE_LINKS_PER_HOST).toBe(2);
  });

  test.each([
    ['login details', 'https://user@shop.example/products/x'],
    ['login details with a password', 'https://user:secret@shop.example/products/x'],
    ['a data: URL', 'data:text/html,<a href="https://shop.example/products/x">x</a>'],
    ['a file: URL', 'file:///etc/passwd'],
    ['a protocol-relative link', '//shop.example/products/x'],
    ['a relative path', '/products/x'],
    ['a vbscript: link', 'vbscript:msgbox(1)'],
    ['a line break inside', 'https://shop.example/products/x\nhttps://evil.example/products/y'],
    ['an IPv6 literal host', 'https://[::1]/products/x'],
    ['a host with an underscore, which is no host name', 'https://my_shop.example/products/x'],
    ['an unparseable host', 'https://shop exa mple/products/x'],
    ['whitespace only', '   '],
  ])('%s is not a link', (_name, url) => {
    expect(pick([url])).toEqual({ stores: [], dropped: [{ hit: 0, reason: 'not_a_link' }] });
  });

  test.each([
    ['one label', 'https://localhost/products/x'],
    ['one label and a port', 'http://shop:8080/products/x'],
    ['one label and a trailing dot', 'https://localhost./products/x'],
    ['one label and two trailing dots', 'https://localhost../products/x'],
    ['no host, as an engine passes it on', 'http:///go/products/AbZa8LIgK1Rq'],
  ])('a host of %s is not a link', (_name, url) => {
    expect(pick([url])).toEqual({ stores: [], dropped: [{ hit: 0, reason: 'not_a_link' }] });
  });

  test('a third slash before a whole host is read past, so the store is kept', () => {
    expect(pick(['http:///shop.example/products/x']).stores).toEqual([
      {
        host: 'shop.example',
        country: null,
        links: [{ hit: 0, url: 'http://shop.example/products/x', signal: 'path' }],
      },
    ]);
  });

  test('the labels counted are the link’s own, before "www." is taken off the store’s name', () => {
    expect(pick(['https://www.com/products/x']).stores.map((s) => s.host)).toEqual(['com']);
  });

  test('watch intake still takes a host of one label: the rule is the filter’s alone', () => {
    expect(normaliseWatchInput('https://localhost/products/x')).toMatchObject({
      ok: true,
      kind: 'product',
      value: 'https://localhost/products/x',
    });
  });

  test('a hit whose url is not a string is not a link, and the rest still count', () => {
    const hits = [
      { url: 42, title: '', snippet: '', engine: 'x' },
      null,
      hit('https://shop.example/products/x'),
    ] as unknown as SearchHit[];
    const out = pickCandidates({ hits, query: '', market: CANADA });
    expect(out.dropped).toEqual([
      { hit: 0, reason: 'not_a_link' },
      { hit: 1, reason: 'not_a_link' },
    ]);
    expect(out.stores.map((s) => s.host)).toEqual(['shop.example']);
  });

  test('a hole in the hits is accounted for as not a link', () => {
    const hits: SearchHit[] = [];
    hits[1] = hit('https://shop.example/products/x');
    const out = pickCandidates({ hits, query: '', market: CANADA });
    expect(out.dropped).toEqual([{ hit: 0, reason: 'not_a_link' }]);
    expect(out.stores[0]?.links.map((l) => l.hit)).toEqual([1]);
  });

  test('a link over the intake length limit is not a link; one under it is read', () => {
    const long = `https://shop.example/products/${'a'.repeat(1_000)}`;
    const fits = `https://shop.example/products/${'b'.repeat(900)}`;
    const out = pick([long, fits]);
    expect(out.dropped).toEqual([{ hit: 0, reason: 'not_a_link' }]);
    expect(out.stores[0]?.links.map((l) => l.hit)).toEqual([1]);
  });

  test('a port is part of the link but not of the store', () => {
    const out = pick(['https://shop.example:8443/products/a', 'https://shop.example/products/b']);
    expect(out.stores).toEqual([
      {
        host: 'shop.example',
        country: null,
        links: [
          { hit: 0, url: 'https://shop.example:8443/products/a', signal: 'path' },
          { hit: 1, url: 'https://shop.example/products/b', signal: 'path' },
        ],
      },
    ]);
  });

  test('a default port is dropped from the clean URL, so it is the same page', () => {
    const out = pick(['https://shop.example:443/products/a', 'https://shop.example/products/a']);
    expect(reasons(out)).toEqual(['duplicate']);
  });

  test('an IDN host is grouped and ranked in punycode', () => {
    const out = pick([
      'https://bücher.example.de/products/p1s',
      'https://xn--bcher-kva.example.de/products/p1s-combo',
    ]);
    expect(out.stores).toEqual([
      {
        host: 'xn--bcher-kva.example.de',
        country: 'DE',
        links: [
          { hit: 0, url: 'https://xn--bcher-kva.example.de/products/p1s', signal: 'path' },
          { hit: 1, url: 'https://xn--bcher-kva.example.de/products/p1s-combo', signal: 'path' },
        ],
      },
    ]);
  });

  test('a look-alike host is its own store: the filter never merges hosts by their letters', () => {
    // The first letter of the second host is a Cyrillic "а" (U+0430).
    const out = pick(['https://amazon.ca/dp/B0DMQ9SKP9', 'https://аmazon.ca/dp/B0DMQ9SKP9']);
    const hosts = out.stores.map((s) => s.host);
    expect(hosts).toHaveLength(2);
    expect(hosts[0]).toBe('amazon.ca');
    expect(hosts[1]).toMatch(/^xn--.*\.ca$/);
  });

  test('upper-case scheme and host are one link with the lower-case one', () => {
    const out = pick(['HTTPS://SHOP.EXAMPLE/products/x', 'https://shop.example/products/x']);
    expect(out.stores[0]?.links).toEqual([
      { hit: 0, url: 'https://shop.example/products/x', signal: 'path' },
    ]);
    expect(reasons(out)).toEqual(['duplicate']);
  });

  test('a host with a trailing dot is the same store', () => {
    const out = pick(['https://shop.example./products/a', 'https://shop.example/products/b']);
    expect(out.stores.map((s) => s.host)).toEqual(['shop.example']);
    expect(out.stores[0]?.links).toHaveLength(2);
  });

  test('thousands of hits: every one is accounted for once, and 25 stores are read', () => {
    const urls = Array.from(
      { length: 5_000 },
      (_, i) => `https://shop${i % 400}.example/products/item-${i}`,
    );
    const out = pick(urls);
    expect(out.stores).toHaveLength(25);
    const hits = [
      ...out.stores.flatMap((s) => s.links.map((l) => l.hit)),
      ...out.dropped.map((d) => d.hit),
    ];
    expect(hits.sort((a, b) => a - b)).toEqual(urls.map((_, i) => i));
    expect(out.stores.every((s) => s.links.length === 2)).toBe(true);
  });

  test('the same hits give the same answer, whatever ran before', () => {
    const urls = [
      'https://shop.example.de/products/item1',
      'https://b.example.com/products/item2',
      'https://a.example.ca/products/item3',
      'https://a.example.com/products/item4',
      'https://shop.example.ca/products/item5',
    ];
    const first = pick(urls);
    pick([...urls].reverse());
    expect(pick(urls)).toEqual(first);
    expect(first.stores.map((s) => s.host)).toEqual([
      'a.example.ca',
      'shop.example.ca',
      'b.example.com',
      'a.example.com',
      'shop.example.de',
    ]);
  });

  test('ties keep hit order, so reversing the hits reverses the stores of one rank', () => {
    const urls = ['https://a.example.com/products/x', 'https://b.example.com/products/x'];
    expect(pick(urls).stores.map((s) => s.host)).toEqual(['a.example.com', 'b.example.com']);
    expect(pick([...urls].reverse()).stores.map((s) => s.host)).toEqual([
      'b.example.com',
      'a.example.com',
    ]);
  });

  test('a market with no valid country ranks no store over another', () => {
    const out = pickCandidates({
      hits: ['https://shop.example.de/products/x', 'https://shop.example.ca/products/x'].map(hit),
      query: '',
      market: { country: 'Canada', currency: 'CAD' },
    });
    expect(out.stores.map((s) => s.host)).toEqual(['shop.example.de', 'shop.example.ca']);
  });

  test('a lower-case country is the same country', () => {
    const out = pickCandidates({
      hits: ['https://shop.example.de/products/x', 'https://shop.example.ca/products/x'].map(hit),
      query: '',
      market: { country: 'ca', currency: 'CAD' },
    });
    expect(out.stores.map((s) => s.host)).toEqual(['shop.example.ca', 'shop.example.de']);
  });

  test('the euro-area storefront is not the shopper’s market for one who pays in another money', () => {
    const out = pickCandidates({
      hits: ['https://eu.store.example.com/products/x', 'https://plain.example.com/products/x'].map(
        hit,
      ),
      query: '',
      market: { country: 'CH', currency: 'CHF' },
    });
    expect(out.stores.map((s) => [s.host, s.country])).toEqual([
      ['plain.example.com', null],
      ['eu.store.example.com', 'EU'],
    ]);
  });

  test('the directory knows hosts with or without www., and its first entry for a host counts', () => {
    const out = pick(
      ['https://shop.example.de/products/x', 'https://www.shop.example.com/products/x'],
      {
        known: [
          { host: 'WWW.Shop.Example.com', country: 'ca', searchable: false },
          { host: 'shop.example.com', country: 'DE', searchable: true },
        ],
      },
    );
    expect(out.stores.map((s) => [s.host, s.country])).toEqual([
      ['shop.example.com', 'CA'],
      ['shop.example.de', 'DE'],
    ]);
  });

  test('a directory entry with no country leaves the host name to say it', () => {
    const out = pick(['https://shop.example.ca/products/x'], {
      known: [{ host: 'shop.example.ca', country: null, searchable: true }],
    });
    expect(out.stores[0]?.country).toBe('CA');
  });

  test('zero links per host reads nothing, each link dropped at the host cap', () => {
    const out = pick(['https://a.example/products/x', 'https://b.example/products/y'], {
      limits: { linksPerHost: 0 },
    });
    expect(out).toEqual({
      stores: [],
      dropped: [
        { hit: 0, reason: 'per_host_cap' },
        { hit: 1, reason: 'per_host_cap' },
      ],
    });
  });

  test('a larger limit is honoured (dig deeper reads more stores)', () => {
    const urls = Array.from({ length: 40 }, (_, i) => `https://s${i}.example/products/x`);
    expect(pick(urls, { limits: { hosts: 30, linksPerHost: 1 } }).stores).toHaveLength(30);
  });

  test.each([
    [{ hosts: -1 }],
    [{ hosts: 2.5 }],
    [{ hosts: Number.NaN }],
    [{ linksPerHost: Number.POSITIVE_INFINITY }],
    [{ linksPerHost: -0.5 }],
  ])('a limit that is not a non-negative integer is refused: %o', (limits) => {
    expect(() => pick(['https://a.example/products/x'], { limits })).toThrow(RangeError);
  });

  test('the result carries no title, snippet or engine', () => {
    const out = pickCandidates({
      hits: [
        {
          url: 'https://shop.example/products/x',
          title: 'CA$999 P1S',
          snippet: 'Now $1,099.00',
          engine: 'bing',
        },
      ],
      query: '',
      market: CANADA,
    });
    const text = JSON.stringify(out);
    expect(text).not.toMatch(/999|1,099|bing|title|snippet|engine|price/i);
  });
});
