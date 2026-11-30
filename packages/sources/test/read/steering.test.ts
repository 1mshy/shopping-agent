// Currency steering of a page read (the owner's ruling of 2026-11-29, S§2.3, S§5.2 "Currency
// steering"): a store that states another currency than the desired one, and offers its own
// same-origin switch to the desired one, is steered through that switch, and the steered read
// stands only when the steered page states the desired currency itself. No network: every answer
// is scripted. The canakit page is the real one, cut (fixtures/canakit-pi5-8gb-switch.html); its
// CAD answer is hand-written (the real CAD page was never read), so its figure is no evidence of
// canakit's CAD price.
import type { PageResult } from '@agentic-dasher/fetch';
import type { FetchOutcome } from '@agentic-dasher/shared';
import { describe, expect, it } from 'vitest';
import type { Market, ReaderContext, ReadRequest } from '../../src/read/contract.ts';
import { readListing } from '../../src/read/ladder.ts';
import { declaredCurrencies, desiredCurrency, findCurrencySwitch } from '../../src/read/steer.ts';
import { CA, fixture, page, request } from '../structured/helpers.ts';

const CANAKIT = 'https://www.canakit.com/raspberry-pi-5-8gb.html';
const SWITCH_CAD = 'https://www.canakit.com/Common/System/SwitchCurrency.aspx?cid=CAD';
const USD_PAGE = fixture('canakit-pi5-8gb-switch.html');
/** Hand-written: the same page as the store would serve it in CAD (the figure is invented). */
const CAD_PAGE = USD_PAGE.replace(
  '<meta property="og:price:amount" content="175.00" />',
  '<meta property="og:price:amount" content="239.95" />',
).replace(
  '<meta property="og:price:currency" content="USD" />',
  '<meta property="og:price:currency" content="CAD" />',
);

interface Call {
  readonly url: string;
  readonly rung: string;
  readonly referer?: string;
}

/** Answers each URL from a list, in turn (the same URL can answer differently the second time). */
function context(routes: Readonly<Record<string, readonly PageResult[]>>): ReaderContext & {
  readonly calls: Call[];
} {
  const calls: Call[] = [];
  const served = new Map<string, number>();
  return {
    calls,
    async get(req) {
      calls.push({ ...req });
      const answers = routes[req.url];
      const n = served.get(req.url) ?? 0;
      served.set(req.url, n + 1);
      const answer = answers?.[Math.min(n, (answers?.length ?? 1) - 1)];
      return (
        answer ?? {
          outcome: { kind: 'not_found', rung: req.rung },
          response: page('<html><title>404</title></html>', req.url, 404),
        }
      );
    },
    now: () => Date.UTC(2026, 10, 29, 22, 10),
  };
}

const ok = (html: string, finalUrl: string): PageResult => ({
  outcome: { kind: 'ok', rung: 'http' },
  response: page(html, finalUrl),
});
const failed = (outcome: FetchOutcome): PageResult => ({ outcome, response: null });

/** The switch answers with the store's redirect target, a page that sets the cookie. */
const switched = ok(
  '<!DOCTYPE html><html><head><title>CanaKit</title></head><body></body></html>',
  'https://www.canakit.com/',
);

describe('desiredCurrency', () => {
  it("is the market's currency until the user sets one", () => {
    expect(desiredCurrency(request(CANAKIT))).toBe('CAD');
  });

  it('is the desired currency the market carries when it carries one', () => {
    const market: Market = { ...CA, desiredCurrency: 'USD' };
    expect(desiredCurrency(request(CANAKIT, null, null, market))).toBe('USD');
  });
});

describe('findCurrencySwitch: detected from the page, never guessed', () => {
  it("finds canakit's own switch: a same-origin link whose parameter is exactly CAD, beside its USD sibling", () => {
    expect(findCurrencySwitch(page(USD_PAGE, CANAKIT), 'USD', 'CAD')).toEqual({
      kind: 'found',
      url: SWITCH_CAD,
      via: 'switch_link',
    });
  });

  it('never takes a GET form that carries no currency (canakit’s Add to Cart)', () => {
    const html = USD_PAGE.replace(/<header[\s\S]*<\/header>/, '');
    expect(findCurrencySwitch(page(html, CANAKIT), 'USD', 'CAD')).toEqual({ kind: 'none' });
  });

  it('needs the sibling: a lone link to ?cid=CAD with nothing for the current currency is no switch', () => {
    const html = USD_PAGE.replace(
      '<li><a class="dropdown-item pb-1" href="/Common/System/SwitchCurrency.aspx?cid=USD">',
      '<li><a class="dropdown-item pb-1" href="/about">',
    );
    expect(findCurrencySwitch(page(html, CANAKIT), 'USD', 'CAD')).toEqual({ kind: 'none' });
  });

  it('the sibling must differ only in that parameter: another path or other parameters do not pair', () => {
    const links = (a: string, b: string) =>
      `<html><head></head><body><a href="${a}">US</a><a href="${b}">CA</a></body></html>`;
    const pairs: [string, string][] = [
      ['/switch?cid=USD', '/other?cid=CAD'],
      ['/switch?cid=USD&x=1', '/switch?cid=CAD&x=2'],
      ['/switch?c=USD', '/switch?cid=CAD'],
    ];
    for (const [a, b] of pairs) {
      expect(findCurrencySwitch(page(links(a, b), CANAKIT), 'USD', 'CAD')).toEqual({
        kind: 'none',
      });
    }
    expect(
      findCurrencySwitch(
        page(links('/switch?cid=USD&x=1', '/switch?x=1&cid=CAD'), CANAKIT),
        'USD',
        'CAD',
      ),
    ).toEqual({
      kind: 'found',
      url: 'https://www.canakit.com/switch?x=1&cid=CAD',
      via: 'switch_link',
    });
  });

  it('only on the same origin: another host, another scheme or port, or user info is never followed', () => {
    const links = (prefix: string) =>
      `<html><body><a href="${prefix}/s?cid=USD">US</a><a href="${prefix}/s?cid=CAD">CA</a></body></html>`;
    for (const prefix of [
      'https://canakit.com',
      'https://evil.example',
      'http://www.canakit.com',
      'https://www.canakit.com:8443',
      'https://user@www.canakit.com',
    ]) {
      expect(findCurrencySwitch(page(links(prefix), CANAKIT), 'USD', 'CAD')).toEqual({
        kind: 'none',
      });
    }
    expect(
      findCurrencySwitch(page(links('https://www.canakit.com'), CANAKIT), 'USD', 'CAD'),
    ).toEqual({ kind: 'found', url: 'https://www.canakit.com/s?cid=CAD', via: 'switch_link' });
  });

  it('the value must be exactly the ISO code: "cad", "CAD " and "CADX" are not CAD', () => {
    for (const value of ['cad', 'CAD%20', 'CADX', 'C%41D%20']) {
      const html = `<html><body><a href="/s?cid=USD">US</a><a href="/s?cid=${value}">CA</a></body></html>`;
      expect(findCurrencySwitch(page(html, CANAKIT), 'USD', 'CAD')).toEqual({ kind: 'none' });
    }
  });

  it('resolves links against the page’s <base href>, and a base on another origin takes the switch away', () => {
    const body = '<a href="s?cid=USD">US</a><a href="s?cid=CAD">CA</a>';
    const own = `<html><head><base href="https://www.canakit.com/Common/"></head><body>${body}</body></html>`;
    expect(findCurrencySwitch(page(own, CANAKIT), 'USD', 'CAD')).toEqual({
      kind: 'found',
      url: 'https://www.canakit.com/Common/s?cid=CAD',
      via: 'switch_link',
    });
    const away = `<html><head><base href="https://cdn.example/"></head><body>${body}</body></html>`;
    expect(findCurrencySwitch(page(away, CANAKIT), 'USD', 'CAD')).toEqual({ kind: 'none' });
  });

  it('two different switches to CAD are ambiguous; the same one twice (header and footer) is one', () => {
    const twice = `<html><body><a href="/s?cid=USD">US</a><a href="/s?cid=CAD">CA</a><footer><a href="/s?cid=USD">US</a><a href="/s?cid=CAD#top">CA</a></footer></body></html>`;
    expect(findCurrencySwitch(page(twice, CANAKIT), 'USD', 'CAD')).toEqual({
      kind: 'found',
      url: 'https://www.canakit.com/s?cid=CAD',
      via: 'switch_link',
    });
    const two = `<html><body><a href="/s?cid=USD">US</a><a href="/s?cid=CAD">CA</a><a href="/t?cur=USD">US</a><a href="/t?cur=CAD">CA</a></body></html>`;
    expect(findCurrencySwitch(page(two, CANAKIT), 'USD', 'CAD')).toEqual({
      kind: 'ambiguous',
      urls: ['https://www.canakit.com/s?cid=CAD', 'https://www.canakit.com/t?cur=CAD'],
    });
  });

  it('a link inside a <template> or an SVG is not a link the store shows', () => {
    const html = `<html><body><template><a href="/s?cid=USD">US</a><a href="/s?cid=CAD">CA</a></template><svg><a href="/s?cid=USD">US</a><a href="/s?cid=CAD">CA</a></svg></body></html>`;
    expect(findCurrencySwitch(page(html, CANAKIT), 'USD', 'CAD')).toEqual({ kind: 'none' });
  });

  it('a GET form whose select offers both currencies: its hidden fields are kept and its action query replaced', () => {
    const html = `<html><body><form action="/currency?old=1"><input type="hidden" name="return" value="/p"><select name="cur"><option value="USD" selected>US</option><option value="CAD">CA</option></select></form></body></html>`;
    expect(findCurrencySwitch(page(html, CANAKIT), 'USD', 'CAD')).toEqual({
      kind: 'found',
      url: 'https://www.canakit.com/currency?return=%2Fp&cur=CAD',
      via: 'switch_form',
    });
  });

  it('a pair of GET forms with a hidden currency each is a switch too', () => {
    const form = (code: string) =>
      `<form method="GET" action="/s"><input type="hidden" name="cid" value="${code}"><button>${code}</button></form>`;
    const html = `<html><body>${form('USD')}${form('CAD')}</body></html>`;
    expect(findCurrencySwitch(page(html, CANAKIT), 'USD', 'CAD')).toEqual({
      kind: 'found',
      url: 'https://www.canakit.com/s?cid=CAD',
      via: 'switch_form',
    });
  });

  it('never a POST form, a form with a field to fill, or a disabled option', () => {
    const select =
      '<select name="cur"><option value="USD">US</option><option value="CAD">CA</option></select>';
    const forms = [
      `<form method="post" action="/s">${select}</form>`,
      `<form action="/s">${select}<input type="text" name="q"></form>`,
      `<form action="/s"><select name="cur"><option value="USD">US</option><option value="CAD" disabled>CA</option></select></form>`,
      `<form action="/s">${select}<select name="other"><option value="USD">x</option></select></form>`,
    ];
    for (const form of forms) {
      expect(
        findCurrencySwitch(page(`<html><body>${form}</body></html>`, CANAKIT), 'USD', 'CAD'),
      ).toEqual({ kind: 'none' });
    }
  });
});

describe('findCurrencySwitch: bounded on a hostile page', () => {
  it('many links, a megabyte href, a form of thousands of fields: quick, and no switch from them', () => {
    const links = Array.from(
      { length: 20_000 },
      (_, i) => `<a href="/s${i}?${'p=x&'.repeat(30)}cid=${i % 2 ? 'CAD' : 'USD'}">x</a>`,
    ).join('');
    const huge = `<a href="/s?${'?&'.repeat(500_000)}cid=CAD">x</a>`;
    const hidden = Array.from(
      { length: 3000 },
      (_, i) => `<input type="hidden" name="h${i}" value="v">`,
    ).join('');
    const form = `<form action="/s">${hidden}<select name="cid"><option>USD</option><option>CAD</option></select></form>`;
    const started = performance.now();
    const result = findCurrencySwitch(
      page(`<html><body>${links}${huge}${form}</body></html>`, CANAKIT),
      'USD',
      'CAD',
    );
    expect(performance.now() - started).toBeLessThan(3_000);
    expect(result).toEqual({ kind: 'none' });
  });

  it('a select’s option text is its value when it has no value attribute', () => {
    const form = `<form action="/s"><select name="cid"><option> USD </option><option>CAD</option></select></form>`;
    expect(
      findCurrencySwitch(page(`<html><body>${form}</body></html>`, CANAKIT), 'USD', 'CAD'),
    ).toEqual({ kind: 'found', url: 'https://www.canakit.com/s?cid=CAD', via: 'switch_form' });
  });
});

describe('declaredCurrencies', () => {
  it('collects what the markup declares: OpenGraph, JSON-LD priceCurrency, microdata priceCurrency', () => {
    const html = `<html><head><meta property="og:price:currency" content="cad"><script type="application/ld+json">{"@type":"Product","offers":[{"@type":"Offer","price":"1","priceCurrency":"CAD"},{"@type":"Offer","priceCurrency":"USD"}]}</script></head><body><div itemscope itemtype="https://schema.org/Offer"><meta itemprop="priceCurrency" content="EUR"></div></body></html>`;
    expect([...declaredCurrencies(page(html, CANAKIT))].sort()).toEqual(['CAD', 'EUR', 'USD']);
    expect(declaredCurrencies(page('<html><body>$5</body></html>', CANAKIT))).toEqual([]);
  });
});

describe('readListing: a page read steered through the store’s own switch', () => {
  it('canakit: USD with a switch to CAD → the switch, then the page again, read in CAD', async () => {
    const ctx = context({
      [CANAKIT]: [ok(USD_PAGE, CANAKIT), ok(CAD_PAGE, CANAKIT)],
      [SWITCH_CAD]: [switched],
    });
    const result = await readListing(request(CANAKIT), [], ctx);
    expect(ctx.calls).toEqual([
      { url: CANAKIT, rung: 'http' },
      { url: SWITCH_CAD, rung: 'http', referer: CANAKIT },
      { url: CANAKIT, rung: 'http' },
    ]);
    expect(result.kind).toBe('read');
    if (result.kind !== 'read') return;
    expect(result.read).toMatchObject({
      method: 'opengraph',
      rung: 'http',
      currency: 'CAD',
      sticker: 23995,
      candidates: [{ method: 'opengraph', confidence: 0.5, value: '239.95' }],
      steering: {
        desired: 'CAD',
        stated: 'USD',
        outcome: 'steered',
        via: 'switch_link',
        url: SWITCH_CAD,
      },
    });
    // What stands is the steered page's reading: the USD figure is not among its candidates.
    expect(result.candidates.map((c) => c.value)).toEqual(['239.95']);
    expect(result.methods.map((m) => [m.method, m.outcome.kind])).toEqual([
      ['json_ld', 'not_applicable'],
      ['microdata', 'not_applicable'],
      ['opengraph', 'read'],
    ]);
  });

  it('a read already in the desired currency is not steered, and asks nothing more', async () => {
    const ctx = context({ [CANAKIT]: [ok(CAD_PAGE, CANAKIT)] });
    const result = await readListing(request(CANAKIT), [], ctx);
    expect(ctx.calls).toHaveLength(1);
    expect(result.kind === 'read' && result.read.currency).toBe('CAD');
    expect(result.kind === 'read' && result.read.steering).toBeUndefined();
  });

  it('the desired currency the market carries steers, not the market currency', async () => {
    const SWITCH_USD = 'https://www.canakit.com/Common/System/SwitchCurrency.aspx?cid=USD';
    const ctx = context({
      [CANAKIT]: [ok(CAD_PAGE, CANAKIT), ok(USD_PAGE, CANAKIT)],
      [SWITCH_USD]: [switched],
    });
    const market: Market = { ...CA, desiredCurrency: 'USD' };
    const result = await readListing(request(CANAKIT, null, null, market), [], ctx);
    expect(ctx.calls.map((c) => c.url)).toEqual([CANAKIT, SWITCH_USD, CANAKIT]);
    expect(result.kind === 'read' && [result.read.currency, result.read.sticker]).toEqual([
      'USD',
      17500,
    ]);
  });

  it('no switch on the page: the store keeps its own currency, and the read says why', async () => {
    const html = USD_PAGE.replace(/<header[\s\S]*<\/header>/, '');
    const ctx = context({ [CANAKIT]: [ok(html, CANAKIT)] });
    const result = await readListing(request(CANAKIT), [], ctx);
    expect(ctx.calls).toHaveLength(1);
    expect(result.kind).toBe('read');
    if (result.kind !== 'read') return;
    expect(result.read).toMatchObject({ currency: 'USD', sticker: 17500 });
    expect(result.read.steering).toMatchObject({
      desired: 'CAD',
      stated: 'USD',
      outcome: 'no_switch',
      via: null,
      url: null,
    });
  });

  it('robots refuses the switch (canakit disallows it): the USD read stands, steering failed', async () => {
    const ctx = context({
      [CANAKIT]: [ok(USD_PAGE, CANAKIT)],
      [SWITCH_CAD]: [failed({ kind: 'refused_by_policy', rung: 'http', reason: 'robots' })],
    });
    const result = await readListing(request(CANAKIT), [], ctx);
    expect(ctx.calls.map((c) => c.url)).toEqual([CANAKIT, SWITCH_CAD]);
    expect(result.kind).toBe('read');
    if (result.kind !== 'read') return;
    expect(result.read).toMatchObject({ currency: 'USD', sticker: 17500 });
    expect(result.read.steering).toMatchObject({ outcome: 'failed', via: 'switch_link' });
    expect(result.read.steering?.detail).toContain('refused_by_policy');
    expect(result.read.steering?.detail).toContain('robots');
  });

  it('a switch that throws, walls or 404s leaves the USD read standing', async () => {
    for (const answer of [
      failed({ kind: 'wall', rung: 'http', vendor: 'cloudflare', mode: 'challenge' }),
      failed({ kind: 'refused_by_policy', rung: 'http', reason: 'budget' }),
      {
        outcome: { kind: 'not_found', rung: 'http' },
        response: page('gone', SWITCH_CAD, 404),
      } as PageResult,
    ]) {
      const ctx = context({ [CANAKIT]: [ok(USD_PAGE, CANAKIT)], [SWITCH_CAD]: [answer] });
      const result = await readListing(request(CANAKIT), [], ctx);
      expect(result.kind === 'read' && result.read.currency).toBe('USD');
      expect(result.kind === 'read' && result.read.steering?.outcome).toBe('failed');
    }
    const throwing: ReaderContext = {
      async get(req) {
        if (req.url === SWITCH_CAD) throw new Error('boom');
        return ok(USD_PAGE, CANAKIT);
      },
      now: () => 0,
    };
    const result = await readListing(request(CANAKIT), [], throwing);
    expect(result.kind === 'read' && result.read.currency).toBe('USD');
    expect(result.kind === 'read' && result.read.steering?.outcome).toBe('failed');
  });

  it('the switch does not take (the page is USD again): the USD read stands, never relabelled', async () => {
    const ctx = context({
      [CANAKIT]: [ok(USD_PAGE, CANAKIT), ok(USD_PAGE, CANAKIT)],
      [SWITCH_CAD]: [switched],
    });
    const result = await readListing(request(CANAKIT), [], ctx);
    expect(ctx.calls).toHaveLength(3);
    expect(result.kind).toBe('read');
    if (result.kind !== 'read') return;
    expect(result.read).toMatchObject({ currency: 'USD', sticker: 17500 });
    expect(result.read.steering).toMatchObject({ outcome: 'failed' });
    expect(result.read.steering?.detail).toContain('USD');
  });

  it('the steered page must state CAD itself: a CAD read from the locale with no declaration does not count', async () => {
    // A bare "$" on a page whose hreflang says en-CA reads as CAD by the store's country, but the
    // page declares no currency: that is the reader's inference, not the store stating CAD.
    const inferred = `<!DOCTYPE html><html lang="en"><head><title>Pi</title><link rel="alternate" hreflang="en-CA" href="${CANAKIT}"><meta property="og:price:amount" content="$239.95"></head><body></body></html>`;
    const ctx = context({
      [CANAKIT]: [ok(USD_PAGE, CANAKIT), ok(inferred, CANAKIT)],
      [SWITCH_CAD]: [switched],
    });
    const result = await readListing(request(CANAKIT), [], ctx);
    expect(result.kind).toBe('read');
    if (result.kind !== 'read') return;
    expect(result.read).toMatchObject({ currency: 'USD', sticker: 17500 });
    expect(result.read.steering).toMatchObject({ outcome: 'failed' });
  });

  it('a steered page that declares CAD and another currency is not taken', async () => {
    const mixed = CAD_PAGE.replace(
      '</head>',
      '<script type="application/ld+json">{"@type":"Offer","priceCurrency":"USD"}</script></head>',
    );
    const ctx = context({
      [CANAKIT]: [ok(USD_PAGE, CANAKIT), ok(mixed, CANAKIT)],
      [SWITCH_CAD]: [switched],
    });
    const result = await readListing(request(CANAKIT), [], ctx);
    expect(result.kind === 'read' && result.read.currency).toBe('USD');
    expect(result.kind === 'read' && result.read.steering?.outcome).toBe('failed');
  });

  it('a steered page that fails or does not read leaves the USD read standing', async () => {
    for (const second of [
      failed({ kind: 'network_error', rung: 'http', code: 'ECONNRESET' }),
      ok('<html><head><title>x</title></head><body></body></html>', CANAKIT),
    ]) {
      const ctx = context({ [CANAKIT]: [ok(USD_PAGE, CANAKIT), second], [SWITCH_CAD]: [switched] });
      const result = await readListing(request(CANAKIT), [], ctx);
      expect(result.kind === 'read' && result.read.currency).toBe('USD');
      expect(result.kind === 'read' && result.read.steering?.outcome).toBe('failed');
    }
  });

  it('no steering for a read of unknown currency or a failed read', async () => {
    const unknown = `<!DOCTYPE html><html><head><title>Pi</title><meta property="og:price:amount" content="175.00"></head><body>${USD_PAGE.slice(USD_PAGE.indexOf('<header'), USD_PAGE.indexOf('</header>'))}</header></body></html>`;
    const ctx = context({ [CANAKIT]: [ok(unknown, CANAKIT)] });
    const result = await readListing(request(CANAKIT), [], ctx);
    expect(ctx.calls).toHaveLength(1);
    expect(result.kind === 'read' && result.read.currency).toBe('unknown');
    expect(result.kind === 'read' && result.read.steering).toBeUndefined();

    const range = USD_PAGE.replace(
      '<meta property="og:type" content="product" />',
      '<meta property="og:type" content="product.group" />',
    );
    const ctx2 = context({ [CANAKIT]: [ok(range, CANAKIT)] });
    const failedRead = await readListing(request(CANAKIT), [], ctx2);
    expect(ctx2.calls).toHaveLength(1);
    expect(failedRead.kind).toBe('failed');
  });

  it('a WooCommerce or Magento store’s switcher is left alone: it shows a conversion', async () => {
    const woo = USD_PAGE.replace(
      '</head>',
      '<meta name="generator" content="WooCommerce 9.4.2" /></head>',
    );
    const magento = USD_PAGE.replace(
      '</head>',
      '<script type="text/x-magento-init">{}</script></head>',
    );
    const cases: [string, ReadRequest][] = [
      [woo, request(CANAKIT)],
      [magento, request(CANAKIT)],
      [
        USD_PAGE,
        request(CANAKIT, null, {
          platform: 'woo',
          marketPrefix: '',
          country: null,
          baseCurrency: 'unknown',
          locale: null,
        }),
      ],
    ];
    for (const [html, req] of cases) {
      const ctx = context({ [CANAKIT]: [ok(html, CANAKIT)], [SWITCH_CAD]: [switched] });
      const result = await readListing(req, [], ctx);
      expect(ctx.calls).toHaveLength(1);
      expect(result.kind === 'read' && result.read.currency).toBe('USD');
      expect(result.kind === 'read' && result.read.steering?.outcome).toBe('no_switch');
    }
  });
});
