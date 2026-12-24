// Who gets one of the judge's 15 places (S§5.4 "Two readings", P2-M1 fix round 2, P2-J2), through a
// search: what the title rules alone call `exact` first; then the rows main's matcher leaves
// `unknown`, as main picks them; then an `exact` this matcher takes back; then a rejection opened for
// the judge. The prompt has them in another order: `unknown`, taken back, `exact`, opened. What main
// says is asked of its frozen copy.
import { decideMatch, type MatchInput, type MatchOptions } from '@agentic-dasher/core';
import { schema } from '@agentic-dasher/db';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { decideMatch as mainDecides } from '../../../../packages/core/test/matching/main/match.ts';
import { JUDGE_MAX, judgeValues, prepare } from '../../src/search/model/judge.ts';
import type { StoredResult } from '../../src/search/types.ts';
import { hits, World } from './harness.ts';

/** With `open` false the pipeline's option does not reach the matcher. */
const option = vi.hoisted(() => ({ open: true }));
vi.mock('@agentic-dasher/core', async (original) => {
  const core = await original<typeof import('@agentic-dasher/core')>();
  return {
    ...core,
    decideMatch: (input: MatchInput, options?: MatchOptions) =>
      core.decideMatch(input, option.open ? options : {}),
  };
});

type Kind = 'ordinary' | 'opened' | 'takenBack' | 'exact';
interface Ask {
  readonly name: string;
  readonly titles: Readonly<Record<Kind, string>>;
  /** The rule that takes its `takenBack` row back. */
  readonly rule: string;
}
const SUFFIX: Ask = {
  name: 'Acme NV900T SSD',
  titles: {
    ordinary: 'Acme SSD',
    opened: 'Acme NV900T M.2 SSD',
    takenBack: 'SSD Acme, NV900',
    exact: 'Acme NV900T SSD',
  },
  rule: 'code_shorter',
};
const PLAIN: Ask = {
  name: 'Acme NV900 SSD',
  titles: {
    ordinary: 'Acme SSD',
    opened: 'Acme NV900 M.2 SSD',
    takenBack: 'M.2 Acme, NV900T',
    exact: 'Acme NV900 SSD',
  },
  rule: 'loosely_named',
};

let w: World | undefined;
afterEach(() => {
  w?.dispose();
  w = undefined;
  option.open = true;
});

const many = (n: number, kind: Kind): Kind[] => Array.from({ length: n }, () => kind);

/**
 * A search that finds one listing a shop, in this order, with a judge that says `exact` to all. The
 * prices do not follow that order, nor does the order the reads finish in, which is the order the
 * listings get their ids in: so a tie broken by either shows.
 */
async function search(kinds: readonly Kind[], { name, titles }: Ask = SUFFIX) {
  w?.dispose();
  const world = new World();
  w = world;
  const urls = kinds.map((_, i) => `https://shop-${i}.example.ca/products/x`);
  for (const [i, url] of urls.entries()) {
    const title = titles[kinds[i] as Kind];
    const sticker = 20_000 + ((i * 7_919 + 13) % 997);
    const delayMs = 100 * (1 + ((i * 5 + 3) % 7));
    world.reads.set(url, [{ read: { title, sticker, condition: 'new' }, delayMs }]);
  }
  world.webAnswers.set(name, { outcome: { hits: hits('searxng:duckduckgo', ...urls) } });
  let sent: number[] = [];
  let wire: unknown = null;
  const service = world.build({
    models: {
      judge: async ({ intent, listings }) => {
        const { send } = prepare(world.db, intent, listings);
        sent = send.map((s) => s.listing.listingId);
        wire = judgeValues(intent, send);
        return sent.map((listingId) => ({ listingId, relation: 'exact', decidedBy: 'model' }));
      },
    },
  });
  const started = service.start({ input: name, origin: 'user' });
  if (!started.ok) throw new Error('not started');
  await world.finish(started.searchRunId);
  expect(world.readCalls).toEqual(urls);
  const stored = world.run(started.searchRunId)?.result as StoredResult;
  if (stored.kind !== 'ranked') throw new Error(`not ranked: ${stored.kind}`);
  const { groups, apart } = stored.result;
  const rows = [...groups.exact, ...groups.substitute, ...groups.used, ...apart];
  const urlOf = new Map(
    world.db.orm
      .select()
      .from(schema.listing)
      .all()
      .map((l) => [l.id, l.urlCanonical]),
  );
  const at = (id: number) => urls.indexOf(urlOf.get(id) ?? '');
  if (kinds.length > 6) {
    const places = [...urlOf.keys()].sort((a, b) => a - b).map(at);
    expect(places, 'the ids do not follow the read order').not.toEqual(urls.map((_, i) => i));
  }
  return {
    /** The places in the read order of the rows that were sent, in the order they were sent. */
    sent: sent.map(at),
    wire,
    row: (place: number) => rows.find((r) => at(r.listingId) === place),
  };
}

/** The places of a kind, in read order. */
const placesOf = (kinds: readonly Kind[], kind: Kind) =>
  kinds.flatMap((k, i) => (k === kind ? [i] : []));

describe.each([SUFFIX, PLAIN])('the rows of a search for $name', ({ name, titles, rule }) => {
  it.each([
    ['ordinary', 'unknown', 'unconfirmed'],
    ['opened', 'other_model', 'lenient_only'],
    ['takenBack', 'exact', rule],
    ['exact', 'exact', 'designators'],
  ] as const)('%s: %s on main, by the rule %s here', (kind, onMain, here) => {
    const input: MatchInput = {
      asked: {
        ...{ name, brand: null, model: null, mpn: null, gtin: null },
        ...{ mustHave: [], packQuantity: null },
      },
      listing: { title: titles[kind], brand: null, mpn: null, gtin: null, variant: {}, url: null },
    };
    expect(mainDecides(input).relation).toBe(onMain);
    expect(decideMatch(input, { openRejections: true }).rule).toBe(here);
  });
});

/**
 * The work: whole searches of up to 25 listings, each on a database of its own, migrated from
 * nothing; the seeded tests run ten. All of it on the harness's fake clock, so nothing is waited for.
 * Under a second a test on a quiet machine, past vitest's own 5 s on a starved one.
 */
const LIMIT = { timeout: 120_000 };

describe("the judge's places", LIMIT, () => {
  it('18 opened rows read first do not push out the one row main would have judged', async () => {
    const { sent, row } = await search([...many(18, 'opened'), 'ordinary']);
    expect(sent).toEqual([18, 0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13]);
    expect(row(18)).toMatchObject({ relation: 'exact', decidedBy: 'model' });
    // An opened row past the last place is left as it was: unconfirmed, never exact.
    for (const place of [14, 15, 16, 17]) {
      expect(row(place)).toMatchObject({ relation: 'unknown', decidedBy: 'rules' });
    }
  });

  it('15 ordinary rows leave no place for an opened one, whatever the read order', async () => {
    const ordinary = many(15, 'ordinary');
    const opened = many(5, 'opened');
    const orders = [
      [...ordinary, ...opened],
      [...opened, ...ordinary],
      ordinary.flatMap((k, i): Kind[] => (i % 3 === 0 ? ['opened', k] : [k])),
    ];
    for (const kinds of orders) {
      expect((await search(kinds)).sent).toEqual(placesOf(kinds, 'ordinary'));
    }
  });

  it('10 ordinary and 10 opened rows in turn: the 10, then the first 5 opened by read order', async () => {
    const kinds = many(10, 'ordinary').flatMap((k): Kind[] => ['opened', k]);
    const { sent } = await search(kinds);
    expect(sent).toEqual([1, 3, 5, 7, 9, 11, 13, 15, 17, 19, 0, 2, 4, 6, 8]);
  });

  it.each([SUFFIX, PLAIN])(
    'an exact taken back ($rule) comes after the rows main judges and before an opened one',
    async (ask) => {
      const kinds = [...many(8, 'opened'), ...many(8, 'takenBack'), ...many(8, 'ordinary')];
      const { sent } = await search(kinds, ask);
      expect(sent).toEqual([16, 17, 18, 19, 20, 21, 22, 23, 8, 9, 10, 11, 12, 13, 14]);
    },
  );

  it('the rows exact by the title rules alone take their places first, and stand before the opened ones', async () => {
    const kinds = Array.from({ length: 24 }, (_, i): Kind => (i % 6 === 2 ? 'exact' : 'ordinary'));
    const { sent, row } = await search(kinds);
    const exact = placesOf(kinds, 'exact');
    expect(sent).toEqual([...placesOf(kinds, 'ordinary').slice(0, JUDGE_MAX - 4), ...exact]);
    for (const p of exact) expect(row(p)).toMatchObject({ relation: 'exact', decidedBy: 'model' });
  });

  it('of 16 rows exact by the title rules alone the last read has no place, and stands as it was', async () => {
    const { sent, row } = await search([...many(3, 'ordinary'), ...many(16, 'exact')]);
    expect(sent).toEqual(Array.from({ length: 15 }, (_, i) => i + 3));
    expect(row(17)).toMatchObject({ relation: 'exact', decidedBy: 'model' });
    expect(row(18)).toMatchObject({ relation: 'exact', decidedBy: 'rules' });
    expect(row(0)).toMatchObject({ relation: 'unknown', decidedBy: 'rules' });
  });

  it("with no such row, and none opened or the option off, the batch is main's to the letter", async () => {
    // Main's: the undecided rows, in read order, the first 15.
    const kinds = Array.from({ length: 24 }, (_, i): Kind => (i % 6 === 2 ? 'opened' : 'ordinary'));
    const on = await search(kinds);
    expect(on.sent).toEqual(placesOf(kinds, 'ordinary').slice(0, JUDGE_MAX));
    option.open = false;
    const off = await search(kinds);
    expect([off.sent, off.wire]).toEqual([on.sent, on.wire]);
    expect(off.row(2)).toMatchObject({ relation: 'other_model', decidedBy: 'rules' });
  });

  it.each([1, 2, 3, 4])(
    'in any read order the places go by class, and the ordinary rows judged are the first main picks (seed %i)',
    async (seed) => {
      // A small generator with a fixed seed (mulberry32), so a failure can be repeated.
      let state = seed;
      const random = () => {
        state = (state + 0x6d2b79f5) | 0;
        let t = Math.imul(state ^ (state >>> 15), 1 | state);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
      };
      const bags: Kind[] = ['ordinary', 'ordinary', 'opened', 'opened', 'takenBack', 'exact'];
      let contested = 0;
      for (let round = 0; round < 10; round++) {
        const length = 12 + Math.floor(random() * 14);
        const kinds = Array.from(
          { length },
          () => bags[Math.floor(random() * bags.length)] as Kind,
        );
        const places = (n: number, kind: Kind) => placesOf(kinds, kind).slice(0, Math.max(0, n));
        const exact = places(JUDGE_MAX, 'exact');
        const ordinary = places(JUDGE_MAX - exact.length, 'ordinary');
        const takenBack = places(JUDGE_MAX - exact.length - ordinary.length, 'takenBack');
        const taken = exact.length + ordinary.length + takenBack.length;
        const opened = places(JUDGE_MAX - taken, 'opened');
        const { sent, row } = await search(kinds);
        const label = `round ${round}: ${kinds.join(' ')}`;
        expect(
          sent.filter((p) => kinds[p] === 'ordinary'),
          label,
        ).toEqual(ordinary);
        expect(sent, label).toEqual([...ordinary, ...takenBack, ...exact, ...opened]);
        const left = kinds.flatMap((k, p) => (k === 'exact' || sent.includes(p) ? [] : [p]));
        if (left.length > 0) contested += 1;
        for (const p of left) expect(row(p)?.relation, label).toBe('unknown');
      }
      // The rounds hold the case the rule is for: more undecided rows than places.
      expect(contested).toBeGreaterThan(0);
    },
  );
});
