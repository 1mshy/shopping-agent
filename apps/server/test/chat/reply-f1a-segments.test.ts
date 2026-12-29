// P2-8b2a-f1a, what a price says it is a price of: the newest search's row of the listing (H1), and
// a stored result this version cannot read, which is passed over. Each reply comes from a run with a
// scripted model and is read by the route.
import { schema } from '@agentic-dasher/db';
import type { ChatSegment } from '@agentic-dasher/shared';
import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { StoredResult } from '../../src/search/types.ts';
import { SEC } from '../search/harness.ts';
import { A, urlOf } from './harness.ts';
import { asks, lastReply, says, Talk } from './run-harness.ts';

const HOUR = 3_600 * SEC;
const CAD = (amountMinor: number) => ({ amountMinor, currency: 'CAD' });

let t: Talk;
let id: number;
beforeEach(async () => {
  t = new Talk();
  id = await t.open();
});
afterEach(() => {
  vi.restoreAllMocks();
  t.dispose();
});

/** A finished search over one page of each host, and an hour after it. */
async function searched(pages: Record<string, object>, query = 'Widget Pro') {
  const reads = Object.entries(pages).map(([host, read]) => [
    urlOf(host),
    { read: { title: 'Widget Pro', ...read } },
  ]);
  t.script(query, Object.fromEntries(reads));
  const started = t.search.start({ input: query, profileId: A, origin: 'user' });
  if (!started.ok) throw new Error(started.code);
  await t.world.finish(started.searchRunId);
  await t.world.advance(HOUR);
  return started.searchRunId;
}
const idOf = (host: string) => t.listing(urlOf(host)).id;

/** The segments of a reply the model gives after it looked at the listings. */
async function replied(text: string, ...listings: number[]): Promise<readonly ChatSegment[]> {
  const look = asks(listings.map((listing_id) => ['get_listing', { listing_id }]));
  return lastReply(await t.ask(id, 'price?', look, says(text))).segments;
}
const priceIn = (segments: readonly ChatSegment[]) => segments.find((s) => s.kind === 'price');
/** The last reply as the route fills it now. */
const again = async () => lastReply(await t.read(id)).segments;

describe('a price says what the newest search’s row says of its listing (H1)', () => {
  it.each([
    ['Widget Pro for parts', 'for_parts'],
    ['Widget Pro Refurbished', 'refurbished'],
  ])('H1-a: a page now titled "%s"', async (title, titleCondition) => {
    await searched({ a: { sticker: 90_000 } });
    const l = idOf('a');
    const before = priceIn(await replied(`The Widget Pro costs {price:${l}}.`, l));
    const judged = { searchId: 1, relation: 'exact', apart: null, sameRead: true };
    expect(before).toMatchObject({
      read: { price: CAD(90_000) },
      judged: { ...judged, titleCondition: null },
    });
    await searched({ a: { sticker: 20_000, title } });
    const now = {
      ...{ kind: 'price', listingId: l, title: 'Widget Pro', host: 'a.example.ca' },
      ...{ kept: true, now: { gone: false } },
      read: {
        ...{ price: CAD(20_000), availability: 'in', condition: 'new' },
        readAt: expect.stringMatching(/Z$/),
      },
      judged: { ...judged, searchId: 2, titleCondition },
    };
    // The reply stored before keeps what it was written from; a new one has what is so now.
    expect(priceIn(await again())).toEqual(before);
    expect(priceIn(await replied(`The Widget Pro costs {price:${l}}.`, l))).toEqual(now);
  });

  it('H1-b: another product, variant or bundle that nothing set apart', async () => {
    const pages = {
      a: { sticker: 90_000 },
      max: { sticker: 50_000, title: 'Widget Pro Max' },
      gadget: { sticker: 5_000, title: 'Gadget Mini' },
      pack: { sticker: 200_000, title: 'Widget Pro 3-pack' },
      bundle: { sticker: 99_000, title: 'Widget Pro with Case Bundle' },
      none: { sticker: 70_000, title: '' },
    };
    await searched(pages);
    const ids = Object.keys(pages).map(idOf);
    const segments = await replied(ids.map((l) => `{price:${l}}`).join(' '), ...ids);
    const shown = segments.flatMap((s) =>
      s.kind === 'price' ? [[s.judged?.relation, s.judged?.apart]] : [],
    );
    expect(shown).toEqual([
      ['exact', null],
      ['other_model', null],
      ['other_line', null],
      ['variant', null],
      ['bundle', null],
      // A page that gave no title: its row says it, where the title cannot.
      ['other_model', null],
    ]);
  });

  it('H1-c: a page that says out of stock', async () => {
    await searched({ a: { sticker: 90_000 }, out: { sticker: 80_000, availability: 'out' } });
    const [a, out] = [idOf('a'), idOf('out')];
    expect(await replied(`{price:${out}} {price:${a}}`, a, out)).toMatchObject([
      { read: { availability: 'out' }, judged: { relation: 'exact', apart: null } },
      { kind: 'text' },
      { read: { availability: 'in' } },
    ]);
  });

  it('H1-d: a listing only a watch follows says that no search did', async () => {
    const watch = t.watches.create(A, { input: urlOf('w') }).watch.id;
    await t.watches.runLookup(watch);
    const l = idOf('w');
    const title = 'Widget Pro (Refurbished)';
    t.db.orm.update(schema.listing).set({ title }).where(eq(schema.listing.id, l)).run();
    expect(await replied(`{price:${l}}`, l)).toEqual([
      {
        ...{ kind: 'price', listingId: l, title, host: 'w.example.ca' },
        ...{ kept: true, read: null, judged: null, now: { gone: false } },
      },
    ]);
  });

  it('H1-e: a title no search had read yet is the listing’s, and no class is that search’s', async () => {
    await searched({ a: { sticker: 90_000, title: '' } });
    const l = idOf('a');
    const title = 'Widget Pro (Refurbished)';
    t.db.orm.update(schema.listing).set({ title }).where(eq(schema.listing.id, l)).run();
    expect(await replied(`{price:${l}}`, l)).toMatchObject([
      { title, judged: { titleCondition: null, relation: 'other_model' } },
    ]);
  });

  it('says of which search it is, also where a watch has read since', async () => {
    await searched({ a: { sticker: 90_000 } });
    const l = idOf('a');
    await searched({ a: { sticker: 90_000 } }, 'Widget Max');
    expect(await replied(`{price:${l}}`, l)).toMatchObject([
      { judged: { searchId: 2, relation: 'other_model', sameRead: true } },
    ]);
    t.watches.create(A, { input: urlOf('a') });
    await t.watches.runLookup(1);
    t.swept(l, { effective: 80_000, availability: 'out' });
    expect(await replied(`{price:${l}}`, l)).toMatchObject([
      {
        read: { price: CAD(80_000), availability: 'out', condition: null },
        judged: { searchId: 2, relation: 'other_model', sameRead: false },
      },
    ]);
  });

  it('a headline says what its own search’s row says: its price is that search’s', async () => {
    const first = await searched({ a: { sticker: 90_000, availability: 'unknown' } });
    const l = idOf('a');
    const pages = { a: { sticker: 20_000, title: 'Widget Pro for parts' } };
    const second = await searched(pages, 'Widget Max');
    const offer = {
      ...{ listingId: l, title: 'Widget Pro', host: 'a.example.ca' },
      ...{ kept: true, now: { gone: false } },
      read: {
        ...{ price: CAD(90_000), availability: 'unknown', condition: 'new' },
        readAt: expect.stringMatching(/Z$/),
      },
      judged: {
        ...{ searchId: first, relation: 'exact', apart: null },
        ...{ titleCondition: null, sameRead: true },
      },
      // What the other search said of it stands beside that, as that search's (P2-8d-f3).
      alsoJudged: [
        {
          ...{ searchId: second, relation: 'other_model', apart: null },
          ...{ titleCondition: 'for_parts', sameRead: false },
        },
      ],
    };
    t.answered(id, `{headline:${first}}`);
    expect(await again()).toEqual([
      { kind: 'headline', searchId: first, offer, noneBecause: null },
    ]);
  });
});

describe('a stored ranked result that cannot be read whole', () => {
  const broken: readonly [string, (whole: Extract<StoredResult, { kind: 'ranked' }>) => object][] =
    [
      ['a kind this version does not know', ({ result }) => ({ kind: 'later', result })],
      ['no result', () => ({ kind: 'ranked' })],
      ['a null result', () => ({ kind: 'ranked', result: null })],
      ['no groups', ({ result: { groups: _, ...rest } }) => ({ kind: 'ranked', result: rest })],
      [
        'a group missing',
        ({ result: { groups, ...rest } }) => ({
          ...{ kind: 'ranked', result: { ...rest, groups: { exact: groups.exact, used: [] } } },
        }),
      ],
      [
        'the rows set apart missing',
        ({ result: { apart: _, ...rest } }) => ({ kind: 'ranked', result: rest }),
      ],
      [
        'a row that is none',
        ({ result }) => ({ kind: 'ranked', result: { ...result, apart: [null] } }),
      ],
      [
        'an object that is no row',
        ({ result }) => ({ kind: 'ranked', result: { ...result, apart: [{ listingId: 1 }] } }),
      ],
    ];

  it.each(broken)('%s: it is passed over, and the others still answer', async (_, breaks) => {
    await searched({ a: { sticker: 90_000 } });
    const newest = await searched({ a: { sticker: 80_000 } });
    const l = idOf('a');
    const whole = t.search.get(newest)?.result;
    if (whole?.kind !== 'ranked') throw new Error('no ranked result');
    t.db.orm
      .update(schema.searchRun)
      .set({ result: breaks(whole) })
      .where(eq(schema.searchRun.id, newest))
      .run();
    const segments = await replied(`{price:${l}} {listing:${l}}`, l);
    expect(segments).toMatchObject([
      { kind: 'price', read: { price: CAD(90_000) }, judged: { relation: 'exact' } },
      { kind: 'text' },
      { kind: 'listing', title: 'Widget Pro' },
    ]);
    // Its own headline is no result, not an error of the whole conversation.
    t.answered(id, `{headline:${newest}}`);
    expect(await again()).toEqual([
      { kind: 'headline', searchId: newest, offer: null, noneBecause: 'no_result' },
    ]);
  });
});
