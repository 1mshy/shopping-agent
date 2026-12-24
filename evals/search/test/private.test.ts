// What of a shop's answer may be cut into the review file, which is passed on. Every person, address
// and token here is invented.
import { describe, expect, it } from 'vitest';
import { fixture } from '../../../packages/sources/test/platform/fake.ts';
import { HIDDEN, piece, privateParts, publicUrl } from '../lib/private.ts';

/** The text with everything hidden that is hidden, but for what is kept. */
const shown = (text: string, markup = true, keep: readonly string[] = []) =>
  piece(
    text,
    { from: 0, to: text.length },
    privateParts(text, markup),
    keep.map((k) => ({ from: text.indexOf(k), to: text.indexOf(k) + k.length })),
  );

describe('the text cut into the review file', () => {
  it('holds none of what a page wrote for its visitor, wherever it stands', () => {
    const marks = {
      csrf: 'csrf-0123456789',
      session: 'sess-0123456789',
      ip: '203.0.113.9',
      ip6: '2001:db8:85a3:0:0:8a2e:370:7334',
      city: 'Kingston',
      email: 'person@example.org',
      jwt: 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.c2lnbmF0dXJl',
      uuid: '3f2b8c1e-9d4a-4b6f-8e2d-1a2b3c4d5e6f',
      hash: '9f86d081884c7d659a2feaa0c55ad015',
      name: 'Alex Example',
    };
    const { csrf, session, ip, ip6, city, email, jwt, uuid, hash, name } = marks;
    const state = `{"csrfToken":"${csrf}","sessionId":"${session}","visitor":{"ip":"${ip}","home":"${ip6}","city":"${city}","email":"${email}"},"trace":"${uuid}","etag":"${hash}","customer":{"id":7,"name":"${name}"}}`;
    for (const text of [
      `<script>window.state=${state}</script>`,
      `<script type="application/json">${state}</script>`,
      `<script type="application/ld+json">${state}</script>`,
      `<div data-state='${state}'></div>`,
      `<div data-state="${state.replaceAll('"', '&quot;')}"></div>`,
      state,
      JSON.stringify({ html: state }),
      `<!-- ${state} -->`,
      `<style>${state}</style>`,
      `<input type="hidden" name="authenticity_token" value="${csrf}"><input value="${session}" type=hidden>`,
      `<meta name="csrf-token" content="${csrf}"><meta content="${city}" name="geo.placename">`,
      `<body data-csrf="${csrf}" data-customer-email="${email}" data-user_city='${city}'>`,
      `<a href="/cart?sid=${session}&amp;geo=${city}">cart</a>`,
      `{"url":"https://a.example/p?x=1\\u0026sid=${session}"}`,
      `var csrfToken = "${csrf}"; var userName='${name}';`,
      `Signed in as ${email} from ${ip} (${ip6}), ${jwt} ${uuid} ${hash}`,
    ]) {
      const said = shown(text);
      expect([text, said.includes(HIDDEN)]).toEqual([text, true]);
      for (const [what, mark] of Object.entries(marks)) {
        expect([text, what, said.includes(mark)]).toEqual([text, what, false]);
      }
    }
  });
  it("leaves a shop's product data as it was sent", () => {
    const product = [
      '{"id": 44000000000002, "title": "2TB / No", "sku": "SSD-2T", "options": {"Capacity": "2TB", "Velocity": "7450"}, "price": 15999, "compare_at_price": 15999}',
      '{"@type":"Offer","price":"149.50","priceCurrency":"CAD","availability":"https://schema.org/InStock","author":"Example","priceSpecification":{"price":149.5}}',
      '<meta property="og:price:amount" content="249.00"><meta itemprop="price" content="249.00"><meta content="CAD" itemprop="priceCurrency">',
      '<img src="//cdn.example/s/files/1/products/case.jpg?v=1700000000&width=1024"><a href="/p?variant=11&sku=A-1">x</a>',
      '<p>Our price <b>C$149.50</b>, was $1,189.00. Ships in 3 to 5 days at 10:30:15.</p>',
    ];
    for (const text of product) expect(shown(text)).toBe(text);
    const recorded = fixture('shopify/ssd-capacity.js.json');
    expect(shown(recorded, false)).toBe(recorded);
  });
  it('shows the price whatever holds it: the block opens, and the private values in it do not', () => {
    const text = `<script>var s={"token":"abc-secret","price":"79.00","city":"Kingston"}</script><script>other={"n":1}</script>`;
    const said = shown(text, true, ['79.00']);
    expect(said).toContain('"price":"79.00"');
    for (const gone of ['abc-secret', 'Kingston', '"n":1']) expect(said).not.toContain(gone);
    // Under a key that is hidden, the price alone stays.
    expect(shown('{"user_price":"79.00 for Alex"}', false, ['79.00'])).toBe(
      `{"user_price":"79.00${HIDDEN}"}`,
    );
  });
  it('cuts a piece out of a hidden part without its other half', () => {
    const text = `price 79.00 ${'word '.repeat(5)}person@example.org`;
    const at = text.indexOf('@');
    for (const to of [at - 2, at, at + 3]) {
      const said = piece(text, { from: 0, to }, privateParts(text, false), []);
      expect(said).toBe(`price 79.00 ${'word '.repeat(5)}${HIDDEN}`);
    }
  });
  it('takes no longer on text built to slow it down', () => {
    const t0 = performance.now();
    for (const part of [
      '<',
      '<input ',
      '<script>',
      '<!--',
      '"',
      "\\'",
      'a',
      '1.',
      'a@',
      '?a=',
      'token:"',
    ]) {
      const text = part.repeat(Math.floor(600_000 / part.length));
      shown(text);
      shown(text, false);
    }
    expect(performance.now() - t0).toBeLessThan(20_000);
  }, 30_000);
});

describe('the address of an answer', () => {
  const listing = 'https://shop.example/p/drive?variant=11&ref=mine';
  it('keeps what names the product and what the listing itself has, and nothing else of its query', () => {
    for (const [url, want] of [
      [listing, listing],
      [
        'https://user:pass@shop.example/p/drive?sid=url-session-42&geo=K7L#city=Kingston',
        'https://shop.example/p/drive',
      ],
      [
        'https://shop.example/p/drive?ref=other&variant=12',
        'https://shop.example/p/drive?variant=12',
      ],
      [
        'https://shop.example/products/drive.js?currency=CAD',
        'https://shop.example/products/drive.js?currency=CAD',
      ],
      ['https://shop.example/p/drive;jsessionid=ABC123', 'https://shop.example/p/drive'],
      [
        'https://shop.example/s/3f2b8c1e-9d4a-4b6f-8e2d-1a2b3c4d5e6f/drive',
        `https://shop.example/s/${HIDDEN}/drive`,
      ],
      ['not an address', HIDDEN],
    ] as const) {
      expect([url, publicUrl(url, listing)]).toEqual([url, want]);
    }
  });
  it('keeps a long id that the listing itself has in its path', () => {
    const own = 'https://shop.example/p/3f2b8c1e-9d4a-4b6f-8e2d-1a2b3c4d5e6f';
    expect(publicUrl(`${own}?sid=1`, own)).toBe(own);
  });
});
