// Point 2 of P2-6a2: the Catalog's terms in the pipeline (S§5.3). A lead only points at a shop:
// what is shown and stored as verified comes from the re-read at the shop. Nothing a Catalog answer
// carried (title, seller, price, link, attribution, lead id) reaches `search_event`,
// `search_run.result_json` or a run record. The coverage record counts the Catalog's leads (code
// facts about the call), as S§4.2 says it does.
import { schema } from '@agentic-dasher/db';
import { afterEach, describe, expect, it } from 'vitest';
import { product, searchReply } from '../../../../packages/sources/test/catalog/fixtures.ts';
import type { CatalogDeps } from '../../src/search/types.ts';
import { World } from './harness.ts';

const LEAD_OK =
  'https://merino-co.example.ca/products/crew-sock?variant=4452&_gsid=Kq7vZp&utm_source=shopify&utm_medium=catalog';
const READ_OK = 'https://merino-co.example.ca/products/crew-sock?variant=4452';
const LEAD_FAILS =
  'https://trailfeet.example.ca/products/hiker-sock-secret-path?_gsid=9Yh2&utm_source=shopify';
const READ_FAILS = 'https://trailfeet.example.ca/products/hiker-sock-secret-path';

describe('the Catalog in the pipeline (S§5.3)', () => {
  let w: World;
  afterEach(() => w.dispose());

  async function run() {
    w = new World();
    w.catalogLeads([
      { url: LEAD_OK, title: 'Zeta Catalog Crew Sock', seller: 'Merino Seller Co' },
      { url: LEAD_FAILS, title: 'Omega Catalog Hiker', seller: 'Trailfeet Seller Inc' },
    ]);
    // The shop's own page answers for the first lead, with its own title and price.
    w.reads.set(READ_OK, [{ read: { title: 'Crew Sock (shop page)', sticker: 2_500 } }]);
    w.reads.set(READ_FAILS, [{ fail: 'network' }]);
    const catalog = w.catalog();
    const svc = w.build({ catalog });
    const started = svc.start({ input: 'crew sock', origin: 'user' });
    if (!started.ok) throw new Error('not started');
    await w.finish(started.searchRunId);
    return started.searchRunId;
  }

  it('asks the Catalog once for the user market and re-reads each lead at its shop without attribution', async () => {
    const id = await run();
    expect(w.catalogSent).toHaveLength(1);
    expect(w.catalogSent[0]?.search).toMatchObject({
      query: 'crew sock',
      country: 'CA',
      currency: 'CAD',
      language: 'en',
      limit: 20,
    });
    expect([...w.readCalls].sort()).toEqual([READ_FAILS, READ_OK].sort());
    expect(w.run(id)?.status).toBe('completed');
  });

  it('writes nothing Catalog-derived to search_event, result_json or a run record', async () => {
    const id = await run();
    const stored = `${w.rawEvents(id)}\n${JSON.stringify(w.run(id)?.result)}`;
    for (const leak of [
      'Zeta Catalog',
      'Omega Catalog',
      'Seller',
      'seller-',
      '1899',
      '18.99',
      '_gsid',
      'utm_',
      'gid://shopify',
      // The failed lead's product path: only a read at the shop could make it shown or stored.
      'hiker-sock-secret-path',
    ]) {
      expect(stored, leak).not.toContain(leak);
    }
    // The verified lead is the shop's page, read in this run: its own title and price.
    expect(stored).toContain('Crew Sock (shop page)');
    expect(stored).toContain('"amountMinor":2500');
    expect(w.run(id)?.runId).toBeNull();
    expect(w.db.orm.select().from(schema.run).all()).toHaveLength(0);
    // No listing for the lead whose shop read failed; the verified one is the shop's URL.
    const listings = w.db.orm.select().from(schema.listing).all();
    expect(listings.map((l) => l.urlCanonical)).toEqual([READ_OK]);
  });

  it('counts the leads under the Catalog, and a verified lead under both the Catalog and its shop', async () => {
    const id = await run();
    const sources = w.run(id)?.coverage as { sources: Record<string, unknown>[] };
    expect(sources.sources.find((s) => s.kind === 'catalog')).toMatchObject({
      enabled: true,
      attempted: true,
      completed: true,
      foundUnverified: 1,
      verified: 1,
    });
    expect(sources.sources.find((s) => s.host === 'merino-co.example.ca')).toMatchObject({
      kind: 'store',
      verified: 1,
    });
    expect(sources.sources.find((s) => s.host === 'trailfeet.example.ca')).toMatchObject({
      kind: 'store',
      attempted: true,
      verified: 0,
      foundUnverified: 1,
    });
  });

  // P2-F7-f3: without its dots such a host is no address, and reading it as one ended the Catalog's part.
  it.each(['..', '...', '....'])(
    'reads the leads after one whose host is shop.1%s',
    async (dots) => {
      w = new World();
      w.catalogLeads([{ url: `https://shop.1${dots}/p/1` }, { url: LEAD_OK }]);
      w.reads.set(READ_OK, [{ read: { title: 'Crew Sock (shop page)', sticker: 2_500 } }]);
      const svc = w.build({ catalog: w.catalog() });
      const started = svc.start({ input: 'crew sock', origin: 'user' });
      if (!started.ok) throw new Error('not started');
      await w.finish(started.searchRunId);
      expect(w.readCalls).toContain(READ_OK);
      expect(w.logs.map((l) => l.event)).not.toContain('catalog_failed');
      expect(w.coverage(started.searchRunId).find((s) => s.kind === 'catalog')).toMatchObject({
        completed: true,
        verified: 1,
      });
    },
  );

  async function answered(body: string | null) {
    w = new World();
    w.catalogBody = body;
    const svc = w.build({ catalog: w.catalog() });
    const started = svc.start({ input: 'crew sock', origin: 'user' });
    if (!started.ok) throw new Error('not started');
    await w.finish(started.searchRunId);
    const source = w.coverage(started.searchRunId).find((s) => s.kind === 'catalog');
    if (source === undefined) throw new Error('no Catalog entry');
    return source;
  }

  it('records what came, what was dropped and why, and what was handed on (P2-V3)', async () => {
    const at = (path: string) => ({ url: `https://sock-shop.example.ca/products/${path}` });
    const source = await answered(
      searchReply([
        product('a', 'Sock', [at('a'), { ...at('us'), currency: 'USD' }]),
        // The shop's second place goes to an address the first already is, but for what is taken off.
        product('b', 'Sock', [at('a?ref=x'), at('b'), at('c')]),
        // The source takes a link of up to 2,048 characters, a read one of up to 1,000.
        product('c', 'Sock', [{ url: `https://other.example.ca/p?x=${'a'.repeat(1_100)}` }]),
        product('d', null, [{}]),
        product('e', 'Sock', [{}]),
        '7',
      ]).replace('"total_count": 6', '"total_count": 20'),
    );
    expect(source.answer).toEqual({
      asked: 20,
      products: 6,
      total: 20,
      offers: 9,
      dropped: {
        other_currency: 1,
        no_link: 0,
        no_title: 1,
        duplicate: 1,
        over_cap: 0,
        malformed: 1,
        not_a_link: 1,
        per_host_cap: 2,
      },
      handedOn: 2,
    });
    expect((source.foundUnverified as number) + (source.verified as number)).toBe(2);
    expect(w.readCalls).toHaveLength(2);
  });

  it('records an answer in which every offer was dropped, and none where the Catalog failed', async () => {
    const all = await answered(searchReply([product('a', 'Sock', [{ currency: 'USD' }])]));
    expect(all).toMatchObject({
      completed: true,
      answer: { products: 1, offers: 1, dropped: { other_currency: 1 }, handedOn: 0 },
    });
    w.dispose();
    const failed = await answered(null);
    expect(failed).toMatchObject({ attempted: true, completed: false });
    expect(failed).not.toHaveProperty('answer');
  });

  describe('a Catalog answer whose counts the record refuses (P2-V3-f1)', () => {
    type Counts = Awaited<ReturnType<CatalogDeps['source']['search']>>['coverage'];

    /** The same search each time, its Catalog's counts passed through `counts`. */
    async function search(counts: (c: Counts) => object) {
      w = new World();
      w.catalogLeads([{ url: LEAD_OK }, { url: LEAD_FAILS }]);
      w.reads.set(READ_OK, [{ read: { title: 'Crew Sock (shop page)', sticker: 2_500 } }]);
      w.reads.set(READ_FAILS, [{ fail: 'network' }]);
      const { source, issuer } = w.catalog();
      const counted: CatalogDeps['source'] = {
        ...source,
        search: async (...asked) => {
          const outcome = await source.search(...asked);
          return { ...outcome, coverage: counts(outcome.coverage) } as typeof outcome;
        },
      };
      const svc = w.build({ catalog: { source: counted, issuer } });
      const started = svc.start({ input: 'crew sock', origin: 'user' });
      if (!started.ok) throw new Error('not started');
      await w.finish(started.searchRunId);
      const row = w.run(started.searchRunId);
      const seen = { row, events: w.events(started.searchRunId), reads: w.readCalls };
      const answers: unknown[] = [];
      const bare = JSON.parse(
        JSON.stringify(seen, (key, value) => {
          if (key !== 'answer') return value;
          answers.push(value);
          return undefined;
        }),
      );
      const logs = w.logs;
      w.dispose();
      return { bare, answers, logs };
    }

    /** A count that is one more each time it is read: what is stored no longer adds up. */
    const growing = (c: Counts) => {
      let n = 0;
      return Object.defineProperty({ ...c.dropped }, 'malformed', {
        enumerable: true,
        get: () => n++,
      });
    };

    it.each<[string, (c: Counts) => object]>([
      ['do not add up', (c) => ({ ...c, dropped: growing(c) })],
      ['hold a negative number', (c) => ({ ...c, returned: { products: -1, total: null } })],
      ['hold a fraction', (c) => ({ ...c, dropped: { ...c.dropped, no_link: 0.5 } })],
      ['name a reason it does not know', (c) => ({ ...c, dropped: { ...c.dropped, dear: 0 } })],
    ])('ends the search as it would when they %s, less the counts', async (_, broken) => {
      const sound = await search((c) => c);
      // In the stored record, in the coverage block and in the end.
      expect(sound.answers).toHaveLength(3);
      expect(sound.bare.row.status).toBe('completed');
      const refused = await search(broken);
      expect(refused.answers).toEqual([]);
      expect(refused.bare).toEqual(sound.bare);
      const searchRunId = sound.bare.row.id;
      expect(refused.logs).toEqual([
        ...sound.logs,
        { level: 'error', event: 'coverage_part_refused', searchRunId, part: 'answer' },
      ]);
    });
  });

  it('states the Catalog switched off when no source is configured', async () => {
    w = new World();
    const svc = w.build({ catalog: null });
    const started = svc.start({ input: 'crew sock', origin: 'user' });
    if (!started.ok) throw new Error('not started');
    await w.finish(started.searchRunId);
    const coverage = w.run(started.searchRunId)?.coverage as { sources: Record<string, unknown>[] };
    expect(coverage.sources.find((s) => s.kind === 'catalog')).toMatchObject({
      enabled: false,
      attempted: false,
    });
  });
});
