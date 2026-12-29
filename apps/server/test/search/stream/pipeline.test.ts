// P2-6b, what the stream gained in the pipeline: a store read the cut left unfinished is patched
// to `cut` before the end (S§5.6); the clarifying chip (S§5.4) is a `clarify` block before the
// coverage block and is kept in the stored result; a refined search runs a ready intent with no
// interpret step.

import { clarifyChip, type RankListing, rankResult } from '@agentic-dasher/core';
import { schema } from '@agentic-dasher/db';
import type { StreamBlock } from '@agentic-dasher/shared';
import { ClarifyRecord, foldStream, SearchIntent } from '@agentic-dasher/shared';
import { afterEach, describe, expect, it } from 'vitest';
import { clarifyRecord, offerableIn } from '../../../src/search/pipeline.ts';
import type { SearchLogRecord, StoredResult } from '../../../src/search/types.ts';
import { hits, SEC, World } from '../harness.ts';

const ENGINE = 'searxng:duckduckgo';
const page = (host: string) => `https://${host}.example.ca/products/widget-pro`;

function blocks(w: World, id: number): StreamBlock[] {
  const folded = foldStream(w.events(id));
  if (!folded.ok) throw new Error(folded.error);
  return folded.blocks;
}
function stateOf(w: World, id: number, host: string): string | undefined {
  const b = blocks(w, id).find((x) => x.type === 'store_read' && x.host === `${host}.example.ca`);
  return b?.type === 'store_read' ? b.state : undefined;
}

describe('a store read the cut left unfinished (S§5.6)', () => {
  let w: World;
  afterEach(() => w.dispose());

  it('is patched from reading to cut before the end at the deadline; a finished read keeps its state', async () => {
    w = new World();
    w.webAnswers.set('Widget Pro', {
      outcome: { hits: hits(ENGINE, page('a'), page('b'), page('c')) },
    });
    w.reads.set(page('a'), [{ delayMs: SEC, read: { title: 'Widget Pro', sticker: 4_999 } }]);
    w.reads.set(page('b'), [{ hang: true, fail: 'no_price' }]);
    w.reads.set(page('c'), [{ delayMs: 2 * SEC, fail: 'wall' }]);
    const svc = w.build();
    const started = svc.start({ input: 'Widget Pro', origin: 'user' });
    if (!started.ok) throw new Error('not started');
    await w.finish(started.searchRunId);
    const id = started.searchRunId;
    expect(stateOf(w, id, 'a')).toBe('priced');
    expect(stateOf(w, id, 'b')).toBe('cut');
    expect(stateOf(w, id, 'c')).toBe('walled');
    const events = w.events(id);
    const cutAt = events.findIndex(
      (e) => e.event === 'patch' && e.ops.some((op) => op.path === '/state' && op.value === 'cut'),
    );
    expect(cutAt).toBeGreaterThan(0);
    expect(cutAt).toBeLessThan(events.length - 1);
    expect(events.at(-1)?.event).toBe('end');
  });

  it('is patched to cut when the run crashes while the read is in flight', async () => {
    w = new World();
    w.webAnswers.set('Widget Pro', { outcome: { hits: hits(ENGINE, page('a')) } });
    w.reads.set(page('a'), [{ hang: true, fail: 'no_price' }]);
    w.directoryStores = [{ storeId: 900, host: 'shop.example.ca', marketPrefix: '' }];
    // The directory arm's failure handling itself throws (its log sink fails), 2 s in: the run
    // crashes, outside every arm, while the read of page a is still `reading`.
    const svc = w.build({
      directory: {
        stores: () => w.directoryStores,
        search: async () => {
          await w.wait({ delayMs: 2 * SEC });
          throw new Error('scripted shop failure');
        },
      },
      log: (record) => {
        w.logs.push(record);
        if (record.event === 'store_search_failed' || record.event === 'directory_failed') {
          throw new Error('log sink failed');
        }
      },
    });
    const started = svc.start({ input: 'Widget Pro', origin: 'user' });
    if (!started.ok) throw new Error('not started');
    const id = started.searchRunId;
    await w.advance(SEC);
    expect(stateOf(w, id, 'a')).toBe('reading');
    await w.finish(id);
    expect(w.run(id)?.status).toBe('failed');
    expect(w.logs.map((r) => r.event)).toContain('search_crashed');
    expect(stateOf(w, id, 'a')).toBe('cut');
    const events = w.events(id);
    const cutAt = events.findIndex(
      (e) => e.event === 'patch' && e.ops.some((op) => op.path === '/state' && op.value === 'cut'),
    );
    expect(cutAt).toBeGreaterThan(0);
    expect(cutAt).toBeLessThan(events.length - 1);
    expect(events.at(-1)).toMatchObject({ event: 'end', status: 'failed' });
  });

  it('is patched to cut at a cancel too', async () => {
    w = new World();
    w.webAnswers.set('Widget Pro', { outcome: { hits: hits(ENGINE, page('a')) } });
    w.reads.set(page('a'), [{ hang: true, fail: 'no_price' }]);
    const svc = w.build();
    const started = svc.start({ input: 'Widget Pro', origin: 'user' });
    if (!started.ok) throw new Error('not started');
    await w.advance(3 * SEC);
    expect(stateOf(w, started.searchRunId, 'a')).toBe('reading');
    svc.cancel(started.searchRunId);
    await w.finish(started.searchRunId);
    expect(w.run(started.searchRunId)?.status).toBe('cancelled');
    expect(stateOf(w, started.searchRunId, 'a')).toBe('cut');
  });
});

describe('the clarifying chip (S§5.4 "Clarify in code")', () => {
  let w: World;
  afterEach(() => w.dispose());

  function storageRun(cheap: number, dear: number) {
    const hosts = ['a', 'b', 'c', 'd'];
    w.webAnswers.set('Widget Pro', { outcome: { hits: hits(ENGINE, ...hosts.map(page)) } });
    for (const [i, h] of hosts.entries()) {
      const storage = i < 2 ? '128 GB' : '256 GB';
      const sticker = (i < 2 ? cheap : dear) + i;
      w.reads.set(page(h), [
        { read: { title: 'Widget Pro', sticker, variant: { Storage: storage } } },
      ]);
    }
    const svc = w.build();
    const started = svc.start({ input: 'Widget Pro', origin: 'user' });
    if (!started.ok) throw new Error('not started');
    return started.searchRunId;
  }

  it('emits one clarify block before the coverage block, and keeps the decision in the result', async () => {
    w = new World();
    const id = storageRun(79_900, 99_900);
    await w.finish(id);
    const all = blocks(w, id);
    const at = all.findIndex((b) => b.type === 'clarify');
    expect(all.filter((b) => b.type === 'clarify')).toHaveLength(1);
    expect(at).toBeLessThan(all.findIndex((b) => b.type === 'coverage'));
    const block = all[at];
    expect(block).toEqual({
      type: 'clarify',
      attribute: 'Storage',
      attributeKey: 'storage',
      options: [
        { value: '128 GB', offers: 2, stores: 2, median: { amountMinor: 79_901, currency: 'CAD' } },
        { value: '256 GB', offers: 2, stores: 2, median: { amountMinor: 99_903, currency: 'CAD' } },
      ],
      spreadBp: expect.any(Number),
      default: 'show_all_grouped',
    });
    const stored = w.run(id)?.result as StoredResult;
    expect(stored.kind).toBe('ranked');
    if (stored.kind !== 'ranked' || block?.type !== 'clarify') return;
    const { type: _, ...chip } = block;
    expect(stored.clarify).toEqual({ ask: true, ...chip });
  });

  it('emits no block when the chip does not ask, and keeps why', async () => {
    w = new World();
    const id = storageRun(79_900, 81_900);
    await w.finish(id);
    expect(blocks(w, id).some((b) => b.type === 'clarify')).toBe(false);
    const stored = w.run(id)?.result as StoredResult;
    expect(stored).toMatchObject({
      kind: 'ranked',
      clarify: { ask: false, reason: 'spread_under_threshold' },
    });
  });

  it('turns a refusal into no block and a coded log record, without its detail', () => {
    const logs: SearchLogRecord[] = [];
    const record = clarifyRecord(
      { ask: false, reason: 'invalid_intent', detail: 'the currency is not one' },
      new Map(),
      (r) => logs.push(r),
      7,
    );
    expect(record).toEqual({ ask: false, reason: 'invalid_intent' });
    expect(logs).toEqual([
      { level: 'warn', event: 'clarify_refused', searchRunId: 7, code: 'invalid_intent' },
    ]);
  });

  type Listings = Parameters<typeof clarifyRecord>[1];
  type Listing = Listings extends ReadonlyMap<number, infer L> ? L : never;
  const cad = (amountMinor: number) => ({ amountMinor, currency: 'CAD' as const });
  /** Listing `id` at store `storeId`, stating `Storage`. */
  const listing = (storeId: number, name = 'Storage') =>
    ({ storeId, options: { [name]: 'x' } }) as unknown as Listing;
  const option = (label: string, amountMinor: number, listingIds: number[]) => ({
    key: label.toLowerCase().replace(/[^a-z0-9]/g, ''),
    label,
    median: cad(amountMinor),
    listingIds,
  });
  const asked = (options: ReturnType<typeof option>[], attribute = 'storage') =>
    ({
      ask: true,
      chip: { attribute, options, spreadBp: 2_500, default: 'show_all_grouped' },
    }) as const;

  // P2-F5 item 1: which values the chip may offer is the core's decision, through the server's
  // `offerableIn` (the refine route's own check); clarifyRecord filters nothing. These three
  // replace the round-2 tests of clarifyRecord's own filter (64 characters, not 65; fewer than two
  // left; a white-space label), now stated on the predicate.
  const intent: SearchIntent = {
    kind: 'exact',
    name: 'Widget Pro',
    brand: null,
    model: null,
    mustHave: [],
    substitutes: [],
    conditions: ['new'],
    packQuantity: null,
    fulfilment: ['delivery', 'pickup'],
    gtin: null,
    mpn: null,
    currency: 'CAD',
    location: { country: 'CA', postalCode: null },
    budget: null,
  };

  /** Ten must-haves, all an intent holds. None is storage, nor capacity, which the matcher takes for it. */
  const TEN = [
    'colour',
    'size',
    'material',
    'pattern',
    'style',
    'width',
    'length',
    'height',
    'weight',
    'voltage',
  ].map((attribute) => ({ attribute, value: 'x' }));

  it('offerableIn: a value the must-have schema refuses is `value`; 64 characters and a space are ok', () => {
    const ok = offerableIn(intent);
    expect(ok('storage', 'b'.repeat(64))).toBe('ok');
    expect(ok('storage', ' ')).toBe('ok');
    for (const refused of ['c'.repeat(65), '', '$128', '10%', '1 TB (€ edition)']) {
      expect(ok('storage', refused), JSON.stringify(refused)).toBe('value');
    }
  });

  it('offerableIn: a refused name, a full intent or a name already held is `intent`, whatever the value', () => {
    const ok = offerableIn(intent);
    expect(ok('costume_size', 'S')).toBe('intent');
    // Fails both ways: the name and the value.
    expect(ok('costume_size', '$5')).toBe('intent');
    const full = offerableIn({
      ...intent,
      mustHave: TEN,
    });
    expect(full('storage', '128 GB')).toBe('intent');
    const held = offerableIn({ ...intent, mustHave: [{ attribute: 'storage', value: '1' }] });
    expect(held('storage', '128 GB')).toBe('intent');
    // Each `ok` is one the refine route's own parse accepts.
    expect(
      SearchIntent.safeParse({ ...intent, mustHave: [{ attribute: 'storage', value: ' ' }] })
        .success,
    ).toBe(true);
  });

  it('clarifyRecord offers every option the chip holds: it filters nothing', () => {
    const listings: Listings = new Map([
      [1, listing(1)],
      [2, listing(2)],
    ]);
    const over = 'c'.repeat(65);
    const record = clarifyRecord(
      asked([option('128 GB', 1_000, [1]), option(over, 1_600, [2])]),
      listings,
      () => {},
      7,
    );
    expect(record.ask && record.options.map((o) => o.value)).toEqual(['128 GB', over]);
  });

  describe('the named cases, through the core and the server’s predicate', () => {
    let next = 1;
    const rank = (price: number, options: Record<string, string>): RankListing => {
      const id = next++;
      return {
        listingId: id,
        storeId: 1_000 + id,
        host: `shop${id}.example.ca`,
        channel: 'retail',
        condition: 'new',
        trustTier: 'known',
        verdict: { relation: 'exact', decidedBy: 'rules' },
        options,
        observation: {
          id: 5_000 + id,
          observedAt: '2026-12-08T10:00:00.000Z',
          currency: 'CAD',
          effective: price,
          landed: null,
          availability: 'in',
        },
      };
    };
    const two = (price: number, options: Record<string, string>) => [
      rank(price, options),
      rank(price, options),
    ];
    function stored(rows: readonly RankListing[], at: SearchIntent = intent): ClarifyRecord {
      const ranked = rankResult({ intent: at, listings: rows });
      if (!ranked.ok) throw new Error(ranked.refusal.code);
      const record = clarifyRecord(
        clarifyChip({
          intent: at,
          listings: rows,
          result: ranked.value,
          offerable: offerableIn(at),
        }),
        new Map(rows.map((l) => [l.listingId, l])),
        () => {},
        7,
      );
      expect(ClarifyRecord.safeParse(record).success).toBe(true);
      return record;
    }

    it('128 GB, 128 GiB and a € edition: no question, spread_under_threshold', () => {
      const rows = [
        ...two(1_000, { Storage: '128 GB' }),
        ...two(1_020, { Storage: '128 GiB' }),
        ...two(3_000, { Storage: '1 TB (€ edition)' }),
      ];
      expect(stored(rows)).toEqual({ ask: false, reason: 'spread_under_threshold' });
    });

    it('128GB and 256GB beside a € edition: asks over the two, with their spread', () => {
      const rows = [
        ...two(1_000, { Storage: '128GB' }),
        ...two(2_000, { Storage: '256GB' }),
        ...two(3_000, { Storage: '1 TB (€ edition)' }),
      ];
      expect(stored(rows)).toMatchObject({
        ask: true,
        attributeKey: 'storage',
        options: [{ value: '128GB' }, { value: '256GB' }],
        spreadBp: 10_000,
      });
    });

    it('one offerable option of three: options_too_long', () => {
      const rows = [
        ...two(1_000, { Storage: '128GB' }),
        ...two(2_000, { Storage: '1 TB (€)' }),
        ...two(3_000, { Storage: '2 TB (€)' }),
      ];
      expect(stored(rows)).toEqual({ ask: false, reason: 'options_too_long' });
    });

    it('storage with 1 TB (€) and 2 TB (€) only: options_too_long', () => {
      const rows = [...two(1_000, { Storage: '1 TB (€)' }), ...two(2_000, { Storage: '2 TB (€)' })];
      expect(stored(rows)).toEqual({ ask: false, reason: 'options_too_long' });
    });

    it('costume_size with S and M far apart: not_refinable', () => {
      const rows = [...two(1_000, { costume_size: 'S' }), ...two(2_000, { costume_size: 'M' })];
      expect(stored(rows)).toEqual({ ask: false, reason: 'not_refinable' });
    });

    it('an intent already holding 10 must-haves: not_refinable', () => {
      const full: SearchIntent = { ...intent, mustHave: TEN };
      const stated = Object.fromEntries(TEN.map((m) => [m.attribute, m.value]));
      const rows = [
        ...two(1_000, { ...stated, Storage: '128GB' }),
        ...two(2_000, { ...stated, Storage: '256GB' }),
      ];
      // The same rows with room for one more must-have ask.
      expect(stored(rows).ask).toBe(true);
      expect(stored(rows, full)).toEqual({ ask: false, reason: 'not_refinable' });
    });

    // P2-F6: an attribute whose usable options make no question is passed over for the next.
    const sizes = () => [...two(1_000, { Size: 'S' }), ...two(1_300, { Size: 'L' })];

    it('storage in € values only, or costume_size, beside a narrower size: asks about size', () => {
      const euro = [...two(1_000, { Storage: '1 TB (€)' }), ...two(2_000, { Storage: '2 TB (€)' })];
      const costume = [
        ...two(1_000, { costume_size: 'XS' }),
        ...two(3_000, { costume_size: 'XL' }),
      ];
      for (const refused of [euro, costume, [...euro, ...costume]]) {
        expect(stored([...refused, ...sizes()])).toMatchObject({
          ask: true,
          attribute: 'Size',
          attributeKey: 'size',
          options: [{ value: 'S' }, { value: 'L' }],
          spreadBp: 3_000,
        });
      }
    });

    it('128 GB and a € edition beside size: asks about size, whatever else storage holds', () => {
      const storage = [
        ...two(1_000, { Storage: '128 GB' }),
        ...two(3_000, { Storage: '1 TB (€ edition)' }),
      ];
      const oneMore = [...storage, rank(1_500, { Storage: '256 GB' })];
      const near = [...storage, ...two(1_020, { Storage: '128 GiB' })];
      for (const [rows, alone] of [
        [storage, 'options_too_long'],
        [oneMore, 'no_open_split'],
        [near, 'spread_under_threshold'],
      ] as const) {
        expect(stored(rows)).toEqual({ ask: false, reason: alone });
        expect(stored([...rows, ...sizes()])).toMatchObject({ ask: true, attributeKey: 'size' });
      }
    });

    it('capacity 5 times apart beside a narrower size: no question, step_too_large', () => {
      const rows = [
        ...two(100, { Capacity: '128 GB' }),
        ...two(500, { Capacity: '1 TB' }),
        ...two(100, { Size: 'S' }),
        ...two(115, { Size: 'L' }),
      ].map((l) => ({ ...l, verdict: { relation: 'variant', decidedBy: 'rules' } as const }));
      expect(stored(rows.slice(4)).ask).toBe(true);
      expect(stored(rows)).toEqual({ ask: false, reason: 'step_too_large' });
    });

    it('a valid intent of 10 must-haves passes over every split: not_refinable', () => {
      const full: SearchIntent = { ...intent, mustHave: TEN.map((m) => ({ ...m, value: 'any' })) };
      expect(SearchIntent.safeParse(full).success).toBe(true);
      const rows = [
        ...two(1_000, { Storage: '128GB' }),
        ...two(2_000, { Storage: '256GB' }),
        ...two(1_000, { Fit: 'slim' }),
        ...two(1_300, { Fit: 'wide' }),
      ];
      expect(stored(rows).ask).toBe(true);
      expect(stored(rows, full)).toEqual({ ask: false, reason: 'not_refinable' });
    });
  });

  it('names the attribute whole: a stated name over 200 characters gives way to the key', () => {
    const long = `Storage${' '.repeat(200)}`.padEnd(260, '_');
    const listings: Listings = new Map([
      [1, listing(1, long)],
      [2, listing(2, long)],
    ]);
    const record = clarifyRecord(
      asked([option('128 GB', 1_000, [1]), option('256 GB', 1_600, [2])]),
      listings,
      () => {},
      7,
    );
    expect(record).toMatchObject({ ask: true, attribute: 'storage', attributeKey: 'storage' });
  });

  it("counts an option's stores as distinct stores, and a listing it cannot place as its own", () => {
    const listings: Listings = new Map([
      [1, listing(7)],
      [2, listing(7)],
      [3, listing(8)],
      [4, listing(9)],
    ]);
    const record = clarifyRecord(
      asked([option('128 GB', 1_000, [1, 2, 3]), option('256 GB', 1_600, [4, 5])]),
      listings,
      () => {},
      7,
    );
    expect(record.ask).toBe(true);
    if (!record.ask) return;
    expect(record.options.map((o) => [o.offers, o.stores])).toEqual([
      [3, 2],
      [2, 2],
    ]);
  });
});

describe('a refined search: a ready intent (S§5.4)', () => {
  let w: World;
  afterEach(() => w.dispose());

  const intent: SearchIntent = {
    kind: 'exact',
    name: 'Widget Pro',
    brand: null,
    model: null,
    mustHave: [{ attribute: 'storage', value: '256 GB' }],
    substitutes: [],
    conditions: ['new'],
    packQuantity: null,
    fulfilment: ['delivery', 'pickup'],
    gtin: null,
    mpn: null,
    currency: 'CAD',
    location: { country: 'CA', postalCode: null },
    budget: null,
  };

  it('runs it with no interpret step, even with a model configured, and links the run it refines', async () => {
    w = new World();
    let interpreted = 0;
    const svc = w.build({
      models: {
        interpret: async () => {
          interpreted += 1;
          throw new Error('not to be called');
        },
      },
    });
    const started = svc.start({ input: 'Widget Pro', intent, refines: 41, origin: 'user' });
    if (!started.ok) throw new Error('not started');
    await w.finish(started.searchRunId);
    expect(interpreted).toBe(0);
    const plan = blocks(w, started.searchRunId).find((b) => b.type === 'plan');
    expect(plan).toEqual({ type: 'plan', mode: 'fast', intent, queries: [] });
    expect(w.intent(started.searchRunId)).toEqual(intent);
    expect(w.run(started.searchRunId)?.budget).toMatchObject({ refines: 41 });
    expect(w.webCalls.map((c) => c.query)).toContain('Widget Pro');
  });

  it('refuses a ready intent whose country alone, or whose currency alone, differs from the market', () => {
    w = new World();
    const svc = w.build();
    const runs = () => w.db.orm.select().from(schema.searchRun).all().length;
    const country = { ...intent, location: { country: 'US', postalCode: null } };
    const currency = { ...intent, currency: 'USD' as const };
    for (const changed of [country, currency]) {
      expect(svc.start({ input: 'Widget Pro', intent: changed, origin: 'user' })).toMatchObject({
        ok: false,
        code: 'market_changed',
      });
    }
    expect(runs()).toBe(0);
    expect(svc.start({ input: 'Widget Pro', intent, origin: 'user' })).toMatchObject({ ok: true });
  });

  it('refuses a ready intent made under another market, and an intent that does not validate', () => {
    w = new World();
    const svc = w.build();
    const usd = {
      ...intent,
      currency: 'USD' as const,
      location: { country: 'US', postalCode: null },
    };
    expect(svc.start({ input: 'Widget Pro', intent: usd, origin: 'user' })).toMatchObject({
      ok: false,
      code: 'market_changed',
    });
    const bad = { ...intent, mustHave: [{ attribute: 'Storage', value: '256 GB' }] };
    expect(svc.start({ input: 'Widget Pro', intent: bad, origin: 'user' })).toMatchObject({
      ok: false,
      code: 'invalid_input',
    });
  });
});
