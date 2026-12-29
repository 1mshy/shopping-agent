// P2-F7: a price tie is not broken by the order of reads (S§5.5 "Price ties"). Rows equal on
// everything the ranking compares are ordered by the store's host, then by the listing's link, never
// by when they were read nor by an id, which follows the order of reads. Where no two rows tie, the
// result is main's exactly (rank.main-f7.ts, frozen).
import type { Condition } from '@agentic-dasher/shared';
import { describe, expect, it } from 'vitest';
import {
  clarifyChip,
  dealPeers,
  type RankListing,
  type ResultRow,
  rankResult,
  type SearchResult,
  type TitleCondition,
} from '../../src/index.ts';
import { generator, INTENT, listing, pick, shuffle } from './fixtures.ts';
import { rankResult as rankBefore } from './rank.main-f7.ts';
import { allRows, hasTie, randomRun, tieKeyOn } from './runs.ts';

const EARLY = '2026-12-08T09:00:00.000Z';
const LATE = '2026-12-08T10:00:00.000Z';

function value(r: ReturnType<typeof rankResult>): SearchResult {
  if (!r.ok) throw new Error(`refused: ${r.refusal.code} ${r.refusal.detail}`);
  return r.value;
}
const rank = (listings: readonly RankListing[]) => value(rankResult({ intent: INTENT, listings }));

/** The two orders of two rows, with either read first and either one's id the lower. */
function everyWay(a: RankListing, b: RankListing): RankListing[][] {
  const read = (l: RankListing, observedAt: string, id: number): RankListing => ({
    ...l,
    listingId: id,
    observation: l.observation && { ...l.observation, id: id + 1_000, observedAt },
  });
  return [
    [EARLY, LATE],
    [LATE, EARLY],
    [LATE, LATE],
  ].flatMap(([s, t]) =>
    [
      [1, 2],
      [2, 1],
    ].flatMap(([i, j]) => {
      const [x, y] = [read(a, s as string, i as number), read(b, t as string, j as number)];
      return [
        [x, y],
        [y, x],
      ];
    }),
  );
}

describe('a price tie', () => {
  it('goes to the first host, whichever was read or given first', () => {
    const at = (host: string) => listing(25_900, { host, link: `https://${host}/products/x` });
    const ways = everyWay(at('b-shop.example'), at('a-shop.example'));
    expect(ways).toHaveLength(12);
    for (const listings of ways) {
      const r = rank(listings);
      expect(r.groups.exact.map((row) => row.host)).toEqual(['a-shop.example', 'b-shop.example']);
      expect(r.headline?.listingId).toBe(r.groups.exact[0]?.listingId);
    }
  });

  it('compares hosts in lower case, by byte', () => {
    const hosts = ['B.example', 'a.example', 'a-b.example', 'a0.example', 'C.example'];
    const r = rank(hosts.map((host) => listing(25_900, { host })));
    expect(r.groups.exact.map((row) => row.host)).toEqual([
      'a-b.example',
      'a.example',
      'a0.example',
      'B.example',
      'C.example',
    ]);
  });

  it('goes by the host before the link', () => {
    const a = listing(25_900, { host: 'a.example', link: 'https://a.example/p' });
    const b = listing(25_900, { host: 'b.example', link: 'http://b.example/p' });
    expect(rank([b, a]).headline?.listingId).toBe(a.listingId);
  });

  it('at one host goes to the first link', () => {
    const at = (path: string) =>
      listing(25_900, { host: 'a.example', storeId: 7, link: `https://a.example/${path}` });
    for (const listings of everyWay(at('p/2'), at('p/1'))) {
      const first = listings.find((l) => l.link === 'https://a.example/p/1');
      expect(rank(listings).headline?.listingId).toBe(first?.listingId);
    }
  });

  /** Both rows' ids in the order ranked, the same whichever is read or given first. */
  function order(a: RankListing, b: RankListing, conditions: Condition[]): string[] {
    const orders = everyWay(a, b).map((listings) => {
      const r = value(rankResult({ intent: { ...INTENT, conditions }, listings }));
      const rows = allRows(r).filter((row) => row.exclusions.length === 0);
      expect(rows).toHaveLength(2);
      const hosts = [...rows].map((row) => row.host);
      const first = rows.find((row) => row.listingId === r.headline?.listingId)?.host;
      return JSON.stringify([first, ...hosts.filter((h) => h !== first)]);
    });
    expect(new Set(orders).size).toBe(1);
    return JSON.parse(orders[0] as string);
  }

  it('O2-a: goes to the one whose page states new, whatever the hosts', () => {
    for (const other of ['refurbished', 'open_box', 'used_good'] as const) {
      const old = listing(25_900, { host: 'a.example', condition: other });
      const fresh = listing(25_900, { host: 'z.example' });
      expect(order(old, fresh, ['new', other]), other).toEqual(['z.example', 'a.example']);
    }
  });

  it('O2-b: then to the one whose title says nothing of its condition', () => {
    const signalled = (host: string, titleCondition: TitleCondition | null, condition: Condition) =>
      listing(25_900, { host, titleCondition, condition });
    for (const [condition, first] of [
      ['new', 'z.example'],
      ['unknown', 'z.example'],
      // A page that states another condition governs: its title's word counts for nothing.
      ['refurbished', 'a.example'],
    ] as const) {
      const said = signalled('a.example', 'refurbished', condition);
      const silent = signalled('z.example', null, condition);
      expect(order(said, silent, ['new', 'refurbished'])[0], condition).toBe(first);
    }
    // The page's condition comes before the title's word.
    const said = signalled('z.example', 'refurbished', 'new');
    const old = signalled('a.example', null, 'refurbished');
    expect(order(said, old, ['new', 'refurbished'])).toEqual(['z.example', 'a.example']);
  });

  it('leaves the link out of the result, and does not throw on one that is no text', () => {
    const bad = { ...listing(25_900, { host: 'a.example' }), link: 7 } as unknown as RankListing;
    const good = listing(25_900, { host: 'a.example', link: 'https://a.example/p/1' });
    const r = rank([good, bad]);
    expect(allRows(r)).toHaveLength(2);
    for (const row of allRows(r)) expect(row).not.toHaveProperty('link');
    // It counts as no link, which comes before any link, whichever id is the lower.
    for (const listings of everyWay(good, bad)) {
      const first = listings.find((l) => typeof l.link !== 'string');
      expect(rank(listings).headline?.listingId).toBe(first?.listingId);
    }
  });
});

/** A random run whose listings are each at a link of their own, as the pipeline gives them. */
function linkedRun(seed: number) {
  const run = randomRun(seed);
  const rand = generator(seed ^ 0x71e5);
  const listings = run.listings.map((l, i) => ({
    ...l,
    link: `https://${l.host}/products/${rand(1_000)}-${i}`,
    options: { Storage: pick(rand, ['128 GB', '256 GB']) },
  }));
  return { ...run, listings };
}

/** A result with every id written as its listing's link, and no read time. */
function byLink(result: unknown, listings: readonly RankListing[]): unknown {
  const links = new Map(listings.map((l) => [l.listingId, l.link]));
  return JSON.parse(
    JSON.stringify(result, (key, v) => {
      if (key === 'listingId') return links.get(v as number);
      if (key === 'listingIds') return (v as number[]).map((id) => links.get(id)).sort();
      return key === 'observationId' || key === 'observedAt' ? undefined : v;
    }),
  );
}

describe('price ties over random runs', () => {
  const RUNS = 1_500;

  it('gives one result for every order, read time and id: headline, groups, peers and chip', () => {
    const seen = { ties: 0, tiedHeadlines: 0, mainDiffers: 0, chips: 0, peers: 0 };
    const said = (run: ReturnType<typeof linkedRun>, listings: readonly RankListing[]) => {
      const result = value(rankResult({ ...run, listings }));
      const chip = clarifyChip({ intent: run.intent, listings, result });
      const peers = allRows(result).map((row) => {
        const links = (byLink(dealPeers(result, row.listingId), listings) as object[]).map((p) =>
          JSON.stringify(p),
        );
        return links.sort();
      });
      if (chip.ask) seen.chips++;
      seen.peers += peers.flat().length;
      return byLink({ result, chip, peers }, listings);
    };
    for (let seed = 1; seed <= RUNS; seed++) {
      const run = linkedRun(seed);
      const rand = generator(seed ^ 0x3c6e);
      const expected = said(run, run.listings);
      const rows = allRows(value(rankResult(run)));
      const headline = rows.find((r) => r.exclusions.length === 0);
      const tieKey = tieKeyOn(run.basis);
      const alike = (row: ResultRow) => rows.filter((r) => tieKey(r) === tieKey(row)).length > 1;
      seen.ties += rows.filter(alike).length;
      if (headline !== undefined && alike(headline)) seen.tiedHeadlines++;
      const main = byLink(value(rankBefore(run)), run.listings);
      let differs = false;
      for (let k = 0; k < 3; k++) {
        // Any order, any read time and any id: more than the rows that tie, which it includes.
        const ids = shuffle(
          rand,
          run.listings.map((l) => l.listingId),
        );
        const again = shuffle(
          rand,
          run.listings.map((l, i) => {
            const o = l.observation;
            const id = ids[i] as number;
            // A time that is no instant makes the listing invalid: that is not a read time.
            const timed = o !== null && o.observedAt.endsWith('Z');
            const observedAt = timed ? pick(rand, [EARLY, LATE]) : (o?.observedAt ?? '');
            return {
              ...l,
              listingId: id,
              observation: o && { ...o, id: id + 1_000_000, observedAt },
            };
          }),
        );
        expect(said(run, again), `seed ${seed}`).toEqual(expected);
        const mainAgain = byLink(value(rankBefore({ ...run, listings: again })), again);
        if (JSON.stringify(mainAgain) !== JSON.stringify(main)) differs = true;
      }
      if (differs) seen.mainDiffers++;
    }
    // Ties are reached, headlines among them, and main's result moved with the reads.
    for (const n of Object.values(seen)) expect(n, JSON.stringify(seen)).toBeGreaterThan(40);
    // The work: 1,500 runs, each ranked four times and more by both rankings and compared whole. A
    // second or so on a quiet machine, past vitest's own 5 s on a starved one.
  }, 120_000);

  it('is main’s result exactly where no two rows tie', () => {
    let compared = 0;
    let rowsCompared = 0;
    for (let seed = 1; seed <= RUNS * 4; seed++) {
      const run = linkedRun(seed);
      const before = value(rankBefore(run));
      if (hasTie(before)) continue;
      expect(value(rankResult(run)), `seed ${seed}`).toEqual(before);
      compared++;
      rowsCompared += allRows(before).length;
    }
    expect(compared).toBeGreaterThan(1_000);
    expect(rowsCompared).toBeGreaterThan(2_000);
    // The work: 6,000 runs, each ranked by both rankings and compared whole.
  }, 120_000);
});
