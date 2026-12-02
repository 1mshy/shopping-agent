// Currency steering of a page read (the owner's rulings of 2026-11-29, S§2.3, S§5.2 "Currency
// steering"; "proven billing only"): a store's own switch found on a page is detected and recorded,
// but a steered price is accepted only on a platform answer stating the currency the store bills
// in, and page markup is no such answer. No page-switch kind has one, so a page switch is never
// asked: the read keeps the store's own currency and says why. No network: every answer is
// scripted. The canakit page is the real one, cut (fixtures/canakit-pi5-8gb-switch.html); its CAD
// answer is hand-written (the real CAD page was never read).
import type { PageResult } from '@agentic-dasher/fetch';
import { describe, expect, it } from 'vitest';
import type { Market, ReaderContext, ReadRequest } from '../../src/read/contract.ts';
import { readListing } from '../../src/read/ladder.ts';
import { desiredCurrency, findCurrencySwitch } from '../../src/read/steer.ts';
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

/** The switch answers with the store's redirect target, a page that sets the cookie. */
const switched = ok(
  '<!DOCTYPE html><html><head><title>CanaKit</title></head><body></body></html>',
  'https://www.canakit.com/',
);
const SWITCH_USD = 'https://www.canakit.com/Common/System/SwitchCurrency.aspx?cid=USD';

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
      element: 'link',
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
      element: 'link',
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
    ).toEqual({ kind: 'found', url: 'https://www.canakit.com/s?cid=CAD', element: 'link' });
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
      element: 'link',
    });
    const away = `<html><head><base href="https://cdn.example/"></head><body>${body}</body></html>`;
    expect(findCurrencySwitch(page(away, CANAKIT), 'USD', 'CAD')).toEqual({ kind: 'none' });
  });

  it('two different switches to CAD are ambiguous; the same one twice (header and footer) is one', () => {
    const twice = `<html><body><a href="/s?cid=USD">US</a><a href="/s?cid=CAD">CA</a><footer><a href="/s?cid=USD">US</a><a href="/s?cid=CAD#top">CA</a></footer></body></html>`;
    expect(findCurrencySwitch(page(twice, CANAKIT), 'USD', 'CAD')).toEqual({
      kind: 'found',
      url: 'https://www.canakit.com/s?cid=CAD',
      element: 'link',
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
      element: 'form',
    });
  });

  it('a pair of GET forms with a hidden currency each is a switch too', () => {
    const form = (code: string) =>
      `<form method="GET" action="/s"><input type="hidden" name="cid" value="${code}"><button>${code}</button></form>`;
    const html = `<html><body>${form('USD')}${form('CAD')}</body></html>`;
    expect(findCurrencySwitch(page(html, CANAKIT), 'USD', 'CAD')).toEqual({
      kind: 'found',
      url: 'https://www.canakit.com/s?cid=CAD',
      element: 'form',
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
    ).toEqual({ kind: 'found', url: 'https://www.canakit.com/s?cid=CAD', element: 'form' });
  });
});

describe('findCurrencySwitch: a form submitted another way is no GET switch (review of PR 55, L5)', () => {
  it('a GET form whose submit button posts, or names its own action, is not a switch', () => {
    const select =
      '<select name="cur"><option value="USD">US</option><option value="CAD">CA</option></select>';
    for (const button of [
      '<button formmethod="post">Go</button>',
      '<button type="submit" formaction="/elsewhere">Go</button>',
      '<input type="submit" formmethod="POST" value="Go">',
      '<input type="image" formaction="/x" src="/go.png" alt="Go">',
    ]) {
      const html = `<html><body><form action="/s">${select}${button}</form></body></html>`;
      expect(findCurrencySwitch(page(html, CANAKIT), 'USD', 'CAD')).toEqual({ kind: 'none' });
    }
  });

  it('a submit button that says get, or a plain button, leaves the GET switch as it is', () => {
    const select =
      '<select name="cur"><option value="USD">US</option><option value="CAD">CA</option></select>';
    for (const button of [
      '<button formmethod="get">Go</button>',
      '<button type="button" formaction="/x">Menu</button>',
      '<input type="submit" value="Go">',
    ]) {
      const html = `<html><body><form action="/s">${select}${button}</form></body></html>`;
      expect(findCurrencySwitch(page(html, CANAKIT), 'USD', 'CAD')).toEqual({
        kind: 'found',
        url: 'https://www.canakit.com/s?cur=CAD',
        element: 'form',
      });
    }
  });
});

/** The canakit page with its header switch replaced by `html`. */
const withSwitch = (html: string) => USD_PAGE.replace(/<header[\s\S]*<\/header>/, html);
/** The reviewer's osCommerce and Zen Cart currency boxes (GET forms, prices from admin rates). */
const OSCOMMERCE_BOXES = [
  '<form name="currencies" action="https://www.canakit.com/index.php" method="get"><select name="currency" onchange="this.form.submit();"><option value="USD" selected>US Dollar</option><option value="CAD">Canadian Dollar</option></select><input type="hidden" name="products_id" value="42"></form>',
  '<form name="currencies_form" action="index.php?main_page=index" method="get"><select name="currency"><option value="USD">US</option><option value="CAD">CA</option></select><input type="hidden" name="main_page" value="product_info"><input type="hidden" name="products_id" value="42"></form>',
];
const WOO_LINKS =
  '<a href="/product/pi5/?currency=USD">USD</a><a href="/product/pi5/?currency=CAD">CAD</a>';
/** WooCommerce pages without the generator tag (security plugins drop it), WOOCS-style links. */
const WOO_PAGES = [
  withSwitch('').replace(
    '<body class="handheld-toolbar-enabled">',
    `<body class="product-template-default single-product woocommerce woocommerce-page">${WOO_LINKS}`,
  ),
  withSwitch(WOO_LINKS).replace(
    '</head>',
    '<link rel="stylesheet" href="/wp-content/plugins/woocommerce/assets/css/woocommerce.css"></head>',
  ),
  withSwitch(WOO_LINKS).replace(
    '</head>',
    '<script src="https://www.canakit.com/wp-content/plugins/woocommerce/assets/js/frontend/cart-fragments.min.js"></script></head>',
  ),
];

describe('readListing: a page switch is recorded, never asked (owner ruling 2026-11-29, proven billing only)', () => {
  it('canakit: a same-origin switch whose CAD page would declare CAD in its markup ends unproven_billing; nothing more is asked', async () => {
    // Even were the switch asked, the CAD page proves only what it displays (og:price:currency),
    // not what the store bills in: markup is not billing evidence.
    const ctx = context({
      [CANAKIT]: [ok(USD_PAGE, CANAKIT), ok(CAD_PAGE, CANAKIT)],
      [SWITCH_CAD]: [switched],
    });
    const result = await readListing(request(CANAKIT), [], ctx);
    expect(ctx.calls).toEqual([{ url: CANAKIT, rung: 'http' }]);
    expect(result.kind).toBe('read');
    if (result.kind !== 'read') return;
    expect(result.read).toMatchObject({ method: 'opengraph', currency: 'USD', sticker: 17500 });
    expect(result.read.steering).toEqual({
      target: 'CAD',
      stated: 'USD',
      outcome: 'unproven_billing',
      via: 'page_switch',
      element: 'link',
      url: SWITCH_CAD,
      detail: expect.stringContaining('bills in'),
    });
    expect(result.candidates.map((c) => c.value)).toEqual(['175.00']);
  });

  it('a read already in the target currency is not steered, and asks nothing more', async () => {
    const ctx = context({ [CANAKIT]: [ok(CAD_PAGE, CANAKIT)] });
    const result = await readListing(request(CANAKIT), [], ctx);
    expect(ctx.calls).toHaveLength(1);
    expect(result.kind === 'read' && result.read.currency).toBe('CAD');
    expect(result.kind === 'read' && result.read.steering).toBeUndefined();
  });

  it('the desired currency the market carries is the target, not the market currency', async () => {
    const ctx = context({ [CANAKIT]: [ok(CAD_PAGE, CANAKIT), ok(USD_PAGE, CANAKIT)] });
    const market: Market = { ...CA, desiredCurrency: 'USD' };
    const result = await readListing(request(CANAKIT, null, null, market), [], ctx);
    expect(ctx.calls.map((c) => c.url)).toEqual([CANAKIT]);
    expect(result.kind === 'read' && [result.read.currency, result.read.sticker]).toEqual([
      'CAD',
      23995,
    ]);
    expect(result.kind === 'read' && result.read.steering).toMatchObject({
      target: 'USD',
      stated: 'CAD',
      outcome: 'unproven_billing',
      url: SWITCH_USD,
    });
  });

  it('no switch on the page: the store keeps its own currency, and the read says why', async () => {
    const ctx = context({ [CANAKIT]: [ok(withSwitch(''), CANAKIT)] });
    const result = await readListing(request(CANAKIT), [], ctx);
    expect(ctx.calls).toHaveLength(1);
    expect(result.kind).toBe('read');
    if (result.kind !== 'read') return;
    expect(result.read).toMatchObject({ currency: 'USD', sticker: 17500 });
    expect(result.read.steering).toMatchObject({
      target: 'CAD',
      stated: 'USD',
      outcome: 'no_switch',
      via: null,
      element: null,
      url: null,
    });
  });

  it('two different switches to CAD: unproven_billing as well, naming neither', async () => {
    const two = withSwitch(
      '<a href="/s?cid=USD">US</a><a href="/s?cid=CAD">CA</a><a href="/t?cur=USD">US</a><a href="/t?cur=CAD">CA</a>',
    );
    const ctx = context({ [CANAKIT]: [ok(two, CANAKIT)] });
    const result = await readListing(request(CANAKIT), [], ctx);
    expect(ctx.calls).toHaveLength(1);
    expect(result.kind === 'read' && result.read.steering).toMatchObject({
      outcome: 'unproven_billing',
      via: 'page_switch',
      url: null,
    });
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
});

describe('readListing: switchers that convert are not used (review of PR 55, H1; ruling 2026-11-29)', () => {
  it('the reviewer’s osCommerce and Zen Cart currency boxes are recorded as such and not used', async () => {
    for (const box of OSCOMMERCE_BOXES) {
      const html = withSwitch(box);
      const found = findCurrencySwitch(page(html, CANAKIT), 'USD', 'CAD');
      expect(found.kind).toBe('found');
      if (found.kind !== 'found') continue;
      const ctx = context({
        [CANAKIT]: [ok(html, CANAKIT), ok(CAD_PAGE, CANAKIT)],
        [found.url]: [switched],
      });
      const result = await readListing(request(CANAKIT), [], ctx);
      expect(ctx.calls).toHaveLength(1);
      expect(result.kind === 'read' && [result.read.currency, result.read.sticker]).toEqual([
        'USD',
        17500,
      ]);
      expect(result.kind === 'read' && result.read.steering).toMatchObject({
        outcome: 'not_used',
        via: 'oscommerce',
        element: 'form',
        url: found.url,
      });
    }
  });

  it('a WooCommerce page without the generator tag (body class, plugin assets) is a WooCommerce switch, not used', async () => {
    for (const html of WOO_PAGES) {
      const ctx = context({
        [CANAKIT]: [ok(html, CANAKIT), ok(CAD_PAGE, CANAKIT)],
        'https://www.canakit.com/product/pi5/?currency=CAD': [switched],
      });
      const result = await readListing(request(CANAKIT), [], ctx);
      expect(ctx.calls).toHaveLength(1);
      expect(result.kind === 'read' && result.read.currency).toBe('USD');
      expect(result.kind === 'read' && result.read.steering).toMatchObject({
        outcome: 'not_used',
        via: 'woo_plugin',
        element: 'link',
      });
    }
  });

  it('a WooCommerce generator tag, a Magento page or a store the directory calls woo or magento: not used', async () => {
    const woo = USD_PAGE.replace(
      '</head>',
      '<meta name="generator" content="WooCommerce 9.4.2" /></head>',
    );
    const magento = USD_PAGE.replace(
      '</head>',
      '<script type="text/x-magento-init">{}</script></head>',
    );
    const hints = (platform: 'woo' | 'magento') => ({
      platform,
      marketPrefix: '',
      country: null,
      baseCurrency: 'unknown' as const,
      locale: null,
    });
    const cases: [string, ReadRequest, string][] = [
      [woo, request(CANAKIT), 'woo_plugin'],
      [magento, request(CANAKIT), 'magento'],
      [USD_PAGE, request(CANAKIT, null, hints('woo')), 'woo_plugin'],
      [USD_PAGE, request(CANAKIT, null, hints('magento')), 'magento'],
    ];
    for (const [html, req, via] of cases) {
      const ctx = context({ [CANAKIT]: [ok(html, CANAKIT)], [SWITCH_CAD]: [switched] });
      const result = await readListing(req, [], ctx);
      expect(ctx.calls).toHaveLength(1);
      expect(result.kind === 'read' && result.read.currency).toBe('USD');
      expect(result.kind === 'read' && result.read.steering).toMatchObject({
        outcome: 'not_used',
        via,
      });
    }
  });
});

describe('readListing: a read is steered to its listing’s own currency (review of PR 55, H2)', () => {
  const usdListing: ReadRequest = { ...request(CANAKIT), listingCurrency: 'USD' };

  it('a listing that adopted USD keeps reading USD: its USD page is not steered at all', async () => {
    const ctx = context({ [CANAKIT]: [ok(USD_PAGE, CANAKIT)], [SWITCH_CAD]: [switched] });
    const result = await readListing(usdListing, [], ctx);
    expect(ctx.calls.map((c) => c.url)).toEqual([CANAKIT]);
    expect(result.kind === 'read' && [result.read.currency, result.read.sticker]).toEqual([
      'USD',
      17500,
    ]);
    expect(result.kind === 'read' && result.read.steering).toBeUndefined();
  });

  it('a listing that adopted USD, on a page now stating CAD, has USD as its target (and it stays unproven)', async () => {
    const ctx = context({ [CANAKIT]: [ok(CAD_PAGE, CANAKIT)], [SWITCH_USD]: [switched] });
    const result = await readListing(usdListing, [], ctx);
    expect(ctx.calls.map((c) => c.url)).toEqual([CANAKIT]);
    expect(result.kind === 'read' && result.read.steering).toMatchObject({
      target: 'USD',
      stated: 'CAD',
      outcome: 'unproven_billing',
      url: SWITCH_USD,
    });
  });

  it('a listing with no currency yet (unknown) has the desired currency as its target', async () => {
    const ctx = context({ [CANAKIT]: [ok(USD_PAGE, CANAKIT)] });
    const result = await readListing({ ...request(CANAKIT), listingCurrency: 'unknown' }, [], ctx);
    expect(result.kind === 'read' && result.read.steering?.target).toBe('CAD');
  });
});
