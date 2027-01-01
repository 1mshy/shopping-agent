// What a search keeps of the stores' answers: the recorder changes nothing of the search, the
// answers behind each price are found by reading them again, and what must not be stored is not.
// Every network here is scripted (shops.ts).
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createRuntime } from '../../../apps/server/src/runtime.ts';
import { createSecretBox } from '../../../apps/server/src/secrets/index.ts';
import { advanceBy, FakeClock, FakeTimers } from '../../../apps/server/test/scheduler/harness.ts';
import { CA, TempDb } from '../../../apps/server/test/sweep/harness.ts';
import { buildObservationRecord } from '../../../packages/core/src/index.ts';
import { type Database, schema } from '../../../packages/db/src/index.ts';
import {
  CookieJars,
  classifyResponse,
  type ExchangeContext,
  fetchPage,
  type HttpNetwork,
} from '../../../packages/fetch/src/index.ts';
import { PLATFORM_READERS, readListing } from '../../../packages/sources/src/index.ts';
import {
  type Asked,
  type KeptPages,
  keepPages,
  type Observed,
  pagesFile,
  readPages,
  recordAnswers,
  writePages,
} from '../lib/pages.ts';
import { KeyLeak } from '../lib/secret.ts';
import {
  html,
  json,
  LINKS,
  MOVED_TO,
  pageOf,
  type Reply,
  SESSION,
  SHOPS,
  SSD,
  shops,
} from './shops.ts';

const KEY = 'sk-fake-0123456789-abcdefgh?>?>';
const T0 = Date.parse('2026-12-08T10:00:00.000Z');
const SEARCH = { runId: 'r1', key: 'a1-mini.ca#1', market: CA };

/** One request as the product makes it, on a clock that reads `at`. */
const ask = (network: HttpNetwork, url: string, at = T0, maxBodyBytes?: number) =>
  fetchPage(
    {
      url,
      rung: 'http',
      deadline: at + 60_000,
      signal: new AbortController().signal,
      ...(maxBodyBytes === undefined ? {} : { maxBodyBytes }),
    },
    { network, jars: new CookieJars(), classify: classifyResponse, now: () => at },
  );

/** Everything these addresses answer, kept, on a clock that goes on by a second a request. */
async function kept(
  routes: Readonly<Record<string, Reply>>,
  urls: readonly string[],
  max?: number,
) {
  let now = T0;
  const recorder = recordAnswers(shops(routes), () => now, max);
  for (const url of urls) {
    await ask(recorder.network, url, now);
    now += 1_000;
  }
  return recorder.asked;
}

/** Every row of every table a search writes, as text. */
const dump = (db: Database) =>
  JSON.stringify(
    [
      schema.searchRun,
      schema.searchEvent,
      schema.store,
      schema.listing,
      schema.listingTitle,
      schema.priceObservation,
      schema.hostPacing,
      schema.hostAccess,
      schema.run,
      schema.runStep,
    ].map((table) => db.orm.select().from(table).all()),
  );

const byHost = (log: readonly string[]) =>
  Object.groupBy(log, (line) => line.split(' ')[0] as string);

describe('recording a search', () => {
  let worlds: TempDb[] = [];
  beforeEach(() => {
    vi.spyOn(Math, 'random').mockReturnValue(0.5);
  });
  afterEach(() => {
    vi.restoreAllMocks();
    for (const world of worlds) world.dispose();
    worlds = [];
  });

  /** One search through the server's own runtime, with every clock in it scripted. */
  async function search(wrap: (network: HttpNetwork, now: () => number) => HttpNetwork) {
    const tmp = new TempDb();
    worlds.push(tmp);
    const clock = new FakeClock(new Date(T0).toISOString());
    const timers = new FakeTimers(clock);
    const net = shops();
    const runtime = createRuntime({
      db: tmp.db,
      dataDir: tmp.dir,
      secrets: createSecretBox(new Uint8Array(32).fill(7)),
      market: () => CA,
      robotsMode: () => 'ignore',
      now: clock.now,
      network: wrap(net, clock.now),
      scheduler: { timers, probe: async () => true },
      search: { timers },
      onError: () => {},
    });
    const started = runtime.search.start({ input: 'Example NVMe SSD 2TB', origin: 'user' });
    if (!started.ok) throw new Error('not started');
    for (let i = 0; i < 60; i++) await advanceBy(clock, [timers], 1_000);
    await runtime.search.settled(started.searchRunId);
    const view = JSON.stringify(runtime.search.get(started.searchRunId));
    await runtime.stop();
    const sent = net.contexts.map((c: ExchangeContext) => [c.deadline, c.headersFor(LINKS.page)]);
    return { rows: dump(tmp.db), view, log: net.log, sent, db: tmp.db };
  }

  it('gives byte for byte the same search with the recorder and without it', async () => {
    const plain = await search((network) => network);
    let asked: readonly Asked[] = [];
    const recorded = await search((network, now) => {
      const recorder = recordAnswers(network, now);
      asked = recorder.asked;
      return recorder.network;
    });
    expect(recorded.rows).toBe(plain.rows);
    expect(recorded.view).toBe(plain.view);
    // Hosts are read at once: what is done to each is the same, in the same order.
    expect(byHost(recorded.log)).toEqual(byHost(plain.log));
    expect(recorded.sent).toEqual(plain.sent);
    // The comparison is of a search that priced something, and the recorder did see it.
    expect(plain.db.orm.select().from(schema.priceObservation).all()).toHaveLength(3);
    expect(asked).toHaveLength(3);
  });

  it('hands on a body that is too long, breaks or is not read as it came', async () => {
    const routes = {
      'https://a.example/long': { body: ['12345', '67890', 'more'] },
      'https://a.example/broken': { body: ['12345'], breaks: true as const },
      'https://a.example/empty': { status: 204 },
      ...SHOPS,
    };
    for (const url of [...Object.keys(routes), 'https://a.example/unknown']) {
      const [plain, under] = [shops(routes), shops(routes)];
      const recorder = recordAnswers(under, () => T0);
      const [a, b] = [await ask(plain, url, T0, 9), await ask(recorder.network, url, T0, 9)];
      expect(b).toEqual(a);
      expect(under.log).toEqual(plain.log);
    }
  });
});

describe('what is kept', () => {
  const pages = (asked: readonly Asked[], rows: readonly Observed[] = []) =>
    keepPages(SEARCH, rows, asked);

  it('is the text, the address it came from and the currency cookie, and no other header', async () => {
    const js = 'https://ssd-shop.example/products/example-nvme-ssd.js';
    const { answers } = await pages(await kept(SHOPS, [js, LINKS.moved]));
    expect(answers[0]).toEqual({
      url: js,
      finalUrl: js,
      status: 200,
      contentType: 'application/json; charset=utf-8',
      at: new Date(T0).toISOString(),
      cartCurrency: 'CAD',
      bytes: Buffer.byteLength(SSD),
      text: SSD,
      omitted: null,
    });
    expect(answers[1]).toMatchObject({
      url: LINKS.moved,
      finalUrl: MOVED_TO,
      text: pageOf('151.25', null),
    });
    expect(JSON.stringify(answers)).not.toContain(SESSION);
  });

  it('is nothing of the Catalog, nor of a store catalog', async () => {
    const recorder = recordAnswers(shops(), () => T0);
    const base = { deadline: T0 + 1, signal: new AbortController().signal, headersFor: () => [] };
    for (const mark of ['globalCatalogSearch', 'catalogSearch']) {
      const context = { ...base, [mark]: {} } as unknown as ExchangeContext;
      const net = recorder.network.open(context);
      await net.exchange('93.184.215.14', 443, 'https://catalog.shopify.com/api/ucp/mcp');
    }
    expect(recorder.asked).toEqual([]);
  });

  it('decodes a body as the product does', async () => {
    const latin = Buffer.from('<p>Prix 1\u00a0234,50\u00a0$ \u00e9t\u00e9</p>', 'latin1');
    const url = 'https://a.example/fr';
    const reply = {
      headers: [['content-type', 'text/html; charset=iso-8859-1']] as const,
      body: [latin.subarray(0, 9), latin.subarray(9)],
    };
    const { answers } = await pages(await kept({ [url]: reply }, [url]));
    expect(answers[0]?.text).toBe('<p>Prix 1\u00a0234,50\u00a0$ \u00e9t\u00e9</p>');
  });

  it('says why a text is not there', async () => {
    const typed = (type: string): Reply => ({ headers: [['content-type', type]], body: ['1234'] });
    const routes = {
      'https://a.example/1': typed('image/png'),
      'https://a.example/2': { ...typed('text/html'), breaks: true as const },
      'https://a.example/3': typed('application/ld+json'),
      'https://a.example/4': { body: ['1234'] },
      'https://a.example/5': typed('text/html'),
    };
    // The cap holds four texts of four bytes: the broken one and the picture count too.
    const { answers } = await pages(await kept(routes, Object.keys(routes), 16));
    expect(answers.map((a) => [a.omitted, a.text, a.bytes])).toEqual([
      ['not_text', null, 4],
      ['not_whole', null, 4],
      [null, '1234', 4],
      [null, '1234', 4],
      ['over_cap', null, 4],
    ]);
  });
});

describe('which answers a price was read from', () => {
  const JS = 'https://us-shop.example/products/example-nvme-ssd';
  const dollars = json(SSD, 'cart_currency=USD; path=/');
  /** What the product would store of a read of `url` at `at`, by its own readers. */
  async function stored(
    routes: Readonly<Record<string, Reply>>,
    url: string,
    at: number,
    held = false,
  ): Promise<Observed> {
    const result = await readListing(
      { url, market: CA, store: null, variant: null },
      PLATFORM_READERS,
      {
        now: () => at,
        get: (request) => ask(shops(routes), request.url, at),
        ...(held
          ? {
              steering: {
                held: (_key: string, since: number) => ({ at: since, detail: 'failed before' }),
                remember: () => {},
                backedOff: () => null,
                backOff: () => {},
              },
            }
          : {}),
      },
    );
    if (result.kind !== 'read') throw new Error(`not read: ${result.reason}`);
    const observedAt = new Date(at).toISOString();
    const built = buildObservationRecord({ ...result.read, observedAt });
    if (!built.ok) throw new Error('no record');
    const { currency, sticker, effective, readPath, rawCandidates } = built.value;
    return {
      ...{ listingId: 1, observationId: 1, url, observedAt },
      ...{ currency, sticker, effective, readPath, rawCandidates },
    };
  }
  const readOf = async (row: Observed, asked: readonly Asked[]) =>
    (await keepPages(SEARCH, [row], asked)).reads[0];

  it('is said only when every stored fact comes out again', async () => {
    const row = await stored(SHOPS, LINKS.page, T0 + 500);
    const asked = await kept(SHOPS, [LINKS.page]);
    expect(row.sticker).toBe(14_950);
    expect(await readOf(row, asked)).toMatchObject({
      ...{ reproduced: true, from: [0], figures: ['149.50'] },
    });
    for (const other of [
      { sticker: 1 },
      { effective: 1 },
      { currency: 'USD' },
      { readPath: 'microdata' },
      { rawCandidates: [] },
    ]) {
      expect(await readOf({ ...row, ...other }, asked)).toEqual({
        ...{ listingId: 1, observationId: 1, url: LINKS.page, reproduced: false },
        ...{ from: [], variant: null, identifiers: null, figures: [] },
        ...{ currency: other.currency ?? 'CAD', place: null },
      });
    }
  });

  it('names the ids of what was priced, and the place where another figure gives another price', async () => {
    const two = (body: string, offers: unknown) => ({
      [LINKS.page]: html(
        `<html lang="en-CA"><body>${body}<p>${'A drive for desks and bags. '.repeat(40)}</p><script type="application/ld+json">${JSON.stringify(
          { '@type': 'Product', name: 'Drive', brand: 'Acme', sku: 'DRV-2T', offers },
        )}</script></body></html>`,
      ),
    });
    const offer = (price: string, over: object = {}) => ({
      ...{ '@type': 'Offer', price, priceCurrency: 'CAD' },
      ...{ availability: 'https://schema.org/InStock', ...over },
    });
    /** The text of the answer from the place the price was read from. */
    const from = async (routes: Readonly<Record<string, Reply>>) => {
      const row = await stored(routes, LINKS.page, T0 + 500);
      const { answers, reads } = await keepPages(
        ...([SEARCH, [row], await kept(routes, [LINKS.page])] as const),
      );
      const { place = null, identifiers } = reads[0] ?? {};
      const text = place === null ? null : answers[place.answer]?.text?.slice(place.from - 9);
      return { place, text, identifiers };
    };
    // Tiles of the brand at the same price stand before the product data.
    const tile = '<p data-price="49.99">Acme cable $49.99</p>'.repeat(4);
    const tiled = await from(two(tile, offer('49.99')));
    expect(tiled.text).toMatch(/^"price":"49\.99","priceCurrency"/);
    expect(tiled.identifiers).toEqual({
      ...{ brand: 'Acme', sku: 'DRV-2T', gtin: null, mpn: null, externalId: null },
    });
    // A script nobody reads states the same beside the same sku, and looks as likely as the data.
    const script = '<script>var x={"sku":"DRV-2T","price":"49.99","unread":1}</script>';
    const twice = await from(two(script, offer('49.99')));
    expect(twice.text).toMatch(/^"price":"49\.99","priceCurrency"/);
    // The cheapest of seven, the last of them, with nothing to name it by but its name.
    const names = [77, 66, 55, 44, 33, 22, 11].map((n) =>
      offer(`${n}.00`, { itemOffered: { '@type': 'Product', name: `Drive ${n}`, color: `C${n}` } }),
    );
    expect((await from(two('<h1>Drive</h1>', names))).text).toMatch(/^"price":"11\.00"/);
    // Stated twice, and refused when the two do not agree: neither place alone can be shown to be it.
    const both = [offer('20.00', { sku: 'S' }), offer('20.00', { sku: 'S' })];
    const said = await from(two('<h1>Drive</h1>', both));
    if (said.place !== null) expect(said.text).toMatch(/^"price":"20\.00"/);
  });

  it('is the last answer that had come when the price was stored', async () => {
    const [before, after] = [
      { [LINKS.page]: html(pageOf('10.00')) },
      { [LINKS.page]: html(pageOf('20.00')) },
    ];
    const asked = [
      ...(await kept(before, [LINKS.page])),
      ...(await kept(before, [LINKS.page])),
      ...(await kept(after, [LINKS.page])),
    ].map((request, i) => Object.assign(request, { at: T0 + i * 1_000 }));
    const from = async (routes: typeof before, at: number) =>
      (await readOf(await stored(routes, LINKS.page, at), asked))?.from;
    expect(await from(before, T0 + 500)).toEqual([0]);
    expect(await from(before, T0 + 1_500)).toEqual([1]);
    expect(await from(after, T0 + 2_500)).toEqual([2]);
    // The older price is not tied to an answer that had been replaced, nor to one yet to come.
    expect(await from(before, T0 + 2_500)).toEqual([]);
    expect(await from(after, T0 + 1_500)).toEqual([]);
    expect(await from(before, T0 - 1)).toEqual([]);
  });

  it('is both answers of a shop asked again in the market currency', async () => {
    const routes = {
      [`${JS}.js`]: dollars,
      [`${JS}.js?currency=CAD`]: json(SSD, 'cart_currency=CAD; path=/'),
    };
    const url = `${JS}?variant=44000000000002`;
    const row = await stored(routes, url, T0 + 5_000);
    expect(row.currency).toBe('CAD');
    const read = await readOf(row, await kept(routes, Object.keys(routes)));
    expect(read).toMatchObject({ reproduced: true, from: [0, 1], variant: '2TB / No' });
  });

  it('is the one answer of a shop whose currency switch was known to fail', async () => {
    const routes = { [`${JS}.js`]: dollars };
    const url = `${JS}?variant=44000000000002`;
    const row = await stored(routes, url, T0 + 5_000, true);
    expect(row.currency).toBe('USD');
    const read = await readOf(row, await kept(routes, Object.keys(routes)));
    expect(read).toMatchObject({ reproduced: true, from: [0] });
  });
});

describe('the file of a search', () => {
  let dir = '';
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'search-pages-test-'));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));
  const some = async (routes: Readonly<Record<string, Reply>> = SHOPS): Promise<KeptPages> =>
    keepPages(SEARCH, [], await kept(routes, Object.keys(routes)));

  it('is read back as written, and leaves no part behind', async () => {
    const pages = await some();
    writePages(dir, pages, KEY);
    expect(readPages(dir, 'r1', SEARCH.key)).toEqual(pages);
    expect(readdirSync(join(dir, 'pages'))).toEqual(['a1-mini.ca.1.json.gz']);
    expect(gunzipSync(readFileSync(join(dir, pagesFile(SEARCH.key)))).toString()).toBe(
      JSON.stringify(pages),
    );
  });
  it.runIf(process.platform !== 'win32')('is read by its owner alone', async () => {
    writePages(dir, await some(), KEY);
    expect(statSync(join(dir, pagesFile(SEARCH.key))).mode & 0o777).toBe(0o600);
  });
  it('is not written when a shop sends the model key back', async () => {
    const pages = await some({ 'https://a.example/': html(`<p>${KEY}</p>`) });
    expect(() => writePages(dir, pages, KEY)).toThrow(KeyLeak);
    expect(existsSync(join(dir, 'pages'))).toBe(false);
  });
  it('is null when there is none, it is cut, or it is of another search', async () => {
    expect(readPages(dir, 'r1', SEARCH.key)).toBeNull();
    writePages(dir, await some({ 'https://a.example/': json('{}') }), null);
    expect(readPages(dir, 'r2', SEARCH.key)).toBeNull();
    const file = join(dir, pagesFile(SEARCH.key));
    writeFileSync(file, readFileSync(file).subarray(0, 20));
    expect(readPages(dir, 'r1', SEARCH.key)).toBeNull();
  });
});
