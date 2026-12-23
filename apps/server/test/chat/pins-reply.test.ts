// P2-8b2a-f2: a reply shows what it was written from, whatever is read or searched later. The named
// cases of the design note, each through a run with a scripted model and the read route.
import { schema } from '@agentic-dasher/db';
import type { ChatSegment } from '@agentic-dasher/shared';
import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NO_PINS, pinsOf, type Shown, shownTo } from '../../src/chat/pins.ts';
import { SENTENCES } from '../../src/chat/sentences.ts';
import { storedReads } from '../../src/chat/stored.ts';
import { SEC } from '../search/harness.ts';
import { A, B, urlOf } from './harness.ts';
import { asks, type Call, lastReply, says, Talk } from './run-harness.ts';

const HOUR = 3_600 * SEC;
const CAD = (amountMinor: number) => ({ amountMinor, currency: 'CAD' });
const NO_REFS = { searchRunIds: [], proposalIds: [] };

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
async function searched(pages: Record<string, object>, query = 'Widget Pro', profileId = A) {
  const reads = Object.entries(pages).map(([host, read]) => [
    urlOf(host),
    { read: { title: 'Widget Pro', ...read } },
  ]);
  t.script(query, Object.fromEntries(reads));
  const started = t.search.start({ input: query, profileId, origin: 'user' });
  if (!started.ok) throw new Error(started.code);
  await t.world.finish(started.searchRunId);
  await t.world.advance(HOUR);
  return started.searchRunId;
}
const idOf = (host: string) => t.listing(urlOf(host)).id;
const look = (...ids: number[]) =>
  asks(ids.map((listing_id): Call => ['get_listing', { listing_id }]));
/** A reply given after a look at the listings; its place in the conversation. */
async function replied(text: string, ...ids: number[]): Promise<number> {
  const steps = ids.length === 0 ? [] : [look(...ids)];
  return (await t.ask(id, 'price?', ...steps, says(text))).messages.length - 1;
}
/** The figures of a reply as the route answers them now. */
async function figures(at: number): Promise<ChatSegment[]> {
  const message = (await t.read(id)).messages[at];
  if (message?.author !== 'assistant') throw new Error('no reply there');
  return message.segments.filter((s) => s.kind !== 'text');
}
const pinsAt = (at: number) => {
  const message = t.store.messages(A, id)?.[at];
  return message?.author === 'assistant' ? message.pins : undefined;
};
const watchOn = async (host: string) => {
  const watch = t.watches.create(A, { input: urlOf(host) }).watch.id;
  await t.watches.runLookup(watch);
  return watch;
};

describe('a reply keeps what it was written from', () => {
  it('a page that turns into one for parts', async () => {
    const first = await searched({ a: { sticker: 90_000 } });
    const l = idOf('a');
    const text = `The Widget Pro costs {price:${l}}.`;
    const old = await replied(text, l);
    const before = await figures(old);
    expect(before).toMatchObject([
      { read: { price: CAD(90_000) }, judged: { searchId: first, titleCondition: null } },
    ]);
    const second = await searched({ a: { sticker: 20_000, title: 'Widget Pro for parts' } });
    const late = await replied(text, l);
    expect(await figures(old)).toEqual(before);
    expect(await figures(late)).toMatchObject([
      { read: { price: CAD(20_000) }, judged: { searchId: second, titleCondition: 'for_parts' } },
    ]);
  });

  it('a row set apart as an outlier, then a search too thin to judge it', async () => {
    const pages = { b: 90_000, c: 91_000, d: 92_000, e: 93_000, low: 1_000 };
    const all = Object.entries(pages).map(([host, sticker]) => [host, { sticker }]);
    const first = await searched(Object.fromEntries(all));
    const l = idOf('low');
    const old = await replied(`{price:${l}}`, l);
    const second = await searched({ low: { sticker: 1_000 } });
    const late = await replied(`{price:${l}}`, l);
    const read = { price: CAD(1_000) };
    expect(await figures(old)).toMatchObject([
      { read, judged: { searchId: first, apart: 'outlier' } },
    ]);
    // Of the later search nothing sets it apart: that is the ranking's to say, not the pin's.
    expect(await figures(late)).toMatchObject([
      { read, judged: { searchId: second, apart: null } },
    ]);
  });

  it('in stock by a search, then a lower price out of stock by the sweep', async () => {
    await searched({ a: { sticker: 90_000 } });
    const l = idOf('a');
    await watchOn('a');
    const old = await replied(`{price:${l}}`, l);
    t.swept(l, { effective: 80_000, availability: 'out' });
    const late = await replied(`{price:${l}}`, l);
    expect(await figures(old)).toMatchObject([
      { read: { price: CAD(90_000), availability: 'in' }, judged: { sameRead: true } },
    ]);
    expect(await figures(late)).toMatchObject([
      { read: { price: CAD(80_000), availability: 'out' }, judged: { sameRead: false } },
    ]);
  });

  it('a case for the product, then a search for the case itself', async () => {
    const pages = { a: { sticker: 90_000 }, box: { sticker: 2_000, title: 'Case for Widget Pro' } };
    const first = await searched(pages);
    const l = idOf('box');
    const text = `The Widget Pro costs {price:${l}}.`;
    const old = await replied(text, l);
    const second = await searched({ box: pages.box }, 'Case for Widget Pro');
    const late = await replied(text, l);
    expect(await figures(old)).toMatchObject([
      { judged: { searchId: first, relation: 'accessory_or_part', apart: 'not_the_product' } },
    ]);
    expect(await figures(late)).toMatchObject([
      { judged: { searchId: second, relation: 'exact', apart: null } },
    ]);
  });

  it('one message does not come to show two prices for one listing', async () => {
    const first = await searched({ a: { sticker: 5_000 }, b: { sticker: 9_900 } });
    const [a, b] = [idOf('a'), idOf('b')];
    const text = `{store:${a}} is cheaper: {price:${a}} against {price:${b}}, {headline:${first}}.`;
    // The headline of a search is known by its id, which `get_listing` shows.
    const old = await replied(text, a, b);
    const before = await figures(old);
    await searched({ a: { sticker: 19_900 } });
    await watchOn('a');
    t.swept(a, { effective: 21_000 });
    expect(await figures(old)).toEqual(before);
    const prices = before.map((s) =>
      s.kind === 'price' ? s.read?.price : s.kind === 'headline' ? s.offer?.read?.price : null,
    );
    expect(prices).toEqual([null, CAD(5_000), CAD(9_900), CAD(5_000)]);
  });

  it('a headline’s condition is the one its own search had, not one learned later', async () => {
    const first = await searched({ a: { sticker: 90_000, condition: 'unknown' } });
    const l = idOf('a');
    const old = await replied(`{headline:${first}}`, l);
    await searched({ a: { sticker: 80_000, condition: 'used_fair' } });
    expect(t.listing(urlOf('a')).condition).toBe('used_fair');
    expect(await figures(old)).toMatchObject([
      { offer: { read: { price: CAD(90_000), condition: 'unknown' } } },
    ]);
    const late = await replied(`{price:${l}}`, l);
    expect(await figures(late)).toMatchObject([{ read: { condition: 'used_fair' } }]);
  });

  it('a page that is gone today says so beside the price of then', async () => {
    await searched({ a: { sticker: 90_000 } });
    const l = idOf('a');
    const old = await replied(`{price:${l}}`, l);
    expect(await figures(old)).toMatchObject([{ now: { gone: false } }]);
    const goneAt = new Date(t.world.clock.ms).toISOString();
    t.db.orm.update(schema.listing).set({ goneAt }).where(eq(schema.listing.id, l)).run();
    expect(await figures(old)).toMatchObject([
      { read: { price: CAD(90_000) }, now: { gone: true } },
    ]);
  });
});

describe('what is pinned is what a tool showed', () => {
  it('not what a search stored between the tool’s answer and the reply', async () => {
    await searched({ a: { sticker: 90_000 } });
    const l = idOf('a');
    t.steps.push(look(l), async (request) => {
      const read = { title: 'Widget Pro', sticker: 70_000 };
      t.script('Widget Pro', { [urlOf('a')]: { read } });
      const later = t.search.start({ input: 'Widget Pro', profileId: A, origin: 'user' });
      if (!later.ok) throw new Error(later.code);
      await t.search.settled(later.searchRunId);
      return says(`{price:${l}}`)(request);
    });
    await t.post(id, 'price?');
    await t.settle();
    expect(t.search.get(2)?.result).toMatchObject({ result: { headline: { price: CAD(70_000) } } });
    expect(lastReply(await t.read(id)).segments).toMatchObject([
      { read: { price: CAD(90_000) }, judged: { searchId: 1 } },
    ]);
  });

  it('by a search of the run itself, its headline too', async () => {
    t.script('Widget Pro', { [urlOf('a')]: { read: { title: 'Widget Pro', sticker: 90_000 } } });
    const view = await t.ask(
      id,
      'find it',
      asks([['search_products', { query: 'Widget Pro' }]]),
      (r) => says(`{headline:1} at {store:${idOf('a')}}, {price:${idOf('a')}}`)(r),
    );
    const read = { price: CAD(90_000), condition: 'new', availability: 'in' };
    expect(lastReply(view).segments.filter((s) => s.kind !== 'text')).toMatchObject([
      { offer: { read, judged: { searchId: 1 } } },
      { kind: 'store' },
      { read, judged: { searchId: 1, sameRead: true } },
    ]);
  });

  it('of a watch list, the watch’s read; what a search made of it is said beside it', async () => {
    const pages = { a: { sticker: 90_000 }, box: { sticker: 2_000, title: 'Case for Widget Pro' } };
    const first = await searched(pages);
    const l = idOf('box');
    await watchOn('box');
    t.swept(l, { effective: 1_500 });
    const view = await t.ask(id, 'mine?', asks([['list_watches', {}]]), says(`{price:${l}}`));
    expect(lastReply(view).segments).toMatchObject([
      {
        read: { price: CAD(1_500), condition: null },
        judged: { searchId: first, apart: 'not_the_product', sameRead: false },
      },
    ]);
  });

  it('an older read when that is what was shown: a watch list knows no search’s price', async () => {
    await searched({ a: { sticker: 90_000 } });
    const l = idOf('a');
    await watchOn('a');
    t.swept(l, { effective: 95_000 });
    await t.world.advance(HOUR);
    await searched({ a: { sticker: 85_000 } });
    const list = asks([['list_watches', {}]]);
    const priced = async (...steps: ReturnType<typeof asks>[]) =>
      lastReply(await t.ask(id, 'price?', ...steps, says(`{price:${l}}`))).segments;
    expect(await priced(list)).toMatchObject([{ read: { price: CAD(95_000) } }]);
    // Shown both, in either order: the newer.
    expect(await priced(look(l), list)).toMatchObject([{ read: { price: CAD(85_000) } }]);
    expect(await priced(list, look(l))).toMatchObject([{ read: { price: CAD(85_000) } }]);
  });

  it('an id only an earlier reply named carries that reply’s pin', async () => {
    const first = await searched({ a: { sticker: 90_000 } });
    const l = idOf('a');
    const text = `{price:${l}} {headline:${first}}`;
    const old = await replied(text, l);
    await searched({ a: { sticker: 70_000 } });
    const late = await replied(text);
    expect(pinsAt(late)).toEqual(pinsAt(old));
    expect(await figures(late)).toEqual(await figures(old));
    // Of two that name it, the newer one's.
    const third = await replied(`{price:${l}}`, l);
    const fourth = await replied(`{price:${l}}`);
    expect(await figures(third)).toMatchObject([{ read: { price: CAD(70_000) } }]);
    expect(await figures(fourth)).toEqual(await figures(third));
  });

  it('an id a tool gave with no price is pinned from the stored rows of that moment', async () => {
    const first = await searched({ a: { sticker: 90_000 } });
    const l = idOf('a');
    const propose = asks([['create_watch', { listing_id: l, target_price_minor: null }]]);
    const view = await t.ask(id, 'watch it', propose, says(`Proposed for {price:${l}}.`));
    const at = view.messages.length - 1;
    await searched({ a: { sticker: 70_000 } });
    expect(await figures(at)).toMatchObject([
      { read: { price: CAD(90_000) }, judged: { searchId: first } },
    ]);
  });

  it('of several shown: the last of each kind, and the newer price, a watch’s on a tie', async () => {
    await searched({ a: { sticker: 90_000 } });
    const l = idOf('a');
    const found = storedReads(t.db).listing(A, l)?.found;
    if (!found) throw new Error('not found');
    const at = (minute: number) => `2026-12-08T10:${10 + minute}:00.000Z`;
    const row = (searchId: number, observationId: number, minute: number, priced = true) => ({
      searchId,
      row: {
        ...{ ...found.row, observationId, observedAt: at(minute) },
        price: priced ? found.row.price : null,
      },
    });
    const watched = (observationId: number, minute: number, priced = true) => ({
      listingId: l,
      price: {
        ...{ effective: priced ? found.row.price : null, sticker: null },
        ...{ observationId, observedAt: at(minute) },
      },
    });
    const pinned = (shown: Partial<Shown>) => {
      const all = { rows: [], watched: [], headlines: [], ...shown };
      const services = { stored: storedReads(t.db), watches: t.watches, search: t.search };
      const [pin] = pinsOf([{ ref: 'price', id: l }], all, [], services, A).listings;
      return [pin?.observationId, pin?.judged?.searchId, pin?.judged?.observationId];
    };
    expect(pinned({ rows: [row(1, 11, 1), row(2, 12, 2)] })).toEqual([12, 2, 12]);
    expect(pinned({ rows: [row(1, 11, 1), row(2, 12, 2, false)] })).toEqual([12, 2, 12]);
    expect(pinned({ rows: [row(1, 11, 3)], watched: [watched(21, 1), watched(22, 4)] })).toEqual([
      ...[22, 1, 11],
    ]);
    expect(pinned({ rows: [row(1, 11, 3)], watched: [watched(21, 3)] })).toEqual([21, 1, 11]);
    expect(pinned({ rows: [row(1, 11, 3)], watched: [watched(21, 2)] })).toEqual([11, 1, 11]);
    expect(pinned({ rows: [row(1, 11, 3)], watched: [watched(21, 4, false)] })).toEqual([
      ...[11, 1, 11],
    ]);
    expect(pinned({ rows: [row(1, 11, 3, false)], watched: [watched(21, 2)] })).toEqual([
      ...[21, 1, 11],
    ]);
    // Of a watch alone, the judgement is the stored one's.
    expect(pinned({ watched: [watched(21, 2)] })).toEqual([21, 1, found.row.observationId]);
  });

  it('a result the loop dropped was not shown', () => {
    const kept = { ...{ content: '{"a":1}', rows: [], headlines: [] } };
    const [one, two] = [1, 2].map((listingId) => ({ listingId, price: null }));
    if (one === undefined || two === undefined) throw new Error('two');
    const noted = [
      { ...kept, watched: [one] },
      { ...kept, content: '{"a":2}', watched: [two] },
    ];
    const results = [
      { content: '{"a":2}', isError: true },
      { content: '{"a":1}', isError: false },
    ];
    expect(shownTo(noted, results).watched).toEqual([one]);
  });

  it('rows left out of a result are noted by no tool', async () => {
    const hosts = Array.from({ length: 10 }, (_, i) => `h${i}`);
    const pages = Object.fromEntries(
      hosts.map((h, i) => [urlOf(h), { read: { title: 'Widget Pro', sticker: 90_000 + i } }]),
    );
    t.script('Widget Pro', pages);
    const shown: Parameters<typeof shownTo>[0][number][] = [];
    const waiting = t.call('search_products', { query: 'Widget Pro' }, { shown });
    await t.world.advance(60 * SEC);
    const { json } = await waiting;
    const ids = json.exact.rows.map((r: { listing_id: number }) => r.listing_id);
    expect(json.exact.left_out).toBeGreaterThan(0);
    expect(new Set(shown[0]?.rows.map((r) => r.row.listingId))).toEqual(new Set(ids));
    expect(shown[0]?.headlines).toMatchObject([{ offer: { listingId: json.headline.listing_id } }]);
  });

  it('watches left out of a list to fit are noted by no tool either', async () => {
    for (let i = 0; i < 25; i++) await watchOn(`w${i}`);
    t.db.orm
      .update(schema.listing)
      .set({ title: 'é'.repeat(300) })
      .run();
    const shown: Parameters<typeof shownTo>[0][number][] = [];
    const { json } = await t.call('list_watches', {}, { shown });
    expect(json.left_out).toBeGreaterThan(0);
    expect(shown[0]?.watched.map((w) => w.listingId)).toEqual(
      json.watches.map(
        (w: { first_tracked_listing: { listing_id: number } }) =>
          w.first_tracked_listing.listing_id,
      ),
    );
  });
});

describe('what stands behind a pin and is gone, or was never kept', () => {
  it('a deleted watch: the price it read stays; the watch says that it is archived', async () => {
    const watch = await watchOn('w');
    const l = idOf('w');
    await searched({ w: { sticker: 50_000 } }, 'Widget Pro', B);
    t.swept(l, { effective: 40_000 });
    const list = asks([['list_watches', {}]]);
    const view = await t.ask(
      id,
      'mine?',
      list,
      says(`{price:${l}} {listing:${l}} {watch:${watch}}`),
    );
    const at = view.messages.length - 1;
    const before = await figures(at);
    // Another profile's search of the same listing is no judgement of this one's.
    expect(before).toMatchObject([{ read: { price: CAD(40_000) }, judged: null }, {}, {}]);
    t.watches.archive(A, watch);
    const [price, listing, archived] = await figures(at);
    expect([price, listing]).toEqual(before.slice(0, 2));
    expect(archived).toMatchObject({ kind: 'watch', status: 'archived' });
  });

  it('a deleted search: the price and what it said stay, the condition is not known', async () => {
    const first = await searched({ a: { sticker: 90_000 } });
    const l = idOf('a');
    const at = await replied(`{price:${l}} {headline:${first}}`, l);
    t.db.orm.delete(schema.searchRun).where(eq(schema.searchRun.id, first)).run();
    const read = { price: CAD(90_000), availability: 'in', condition: null };
    const judged = { searchId: first, relation: 'exact', apart: null };
    expect(await figures(at)).toMatchObject([{ read, judged }, { offer: { read, judged } }]);
  });

  it('a reply stored without pins says that what it was written from is not kept', async () => {
    const own = await searched({ a: { sticker: 90_000 } });
    const theirs = await searched({ b: { sticker: 80_000 } }, 'Widget Max', B);
    const [a, b] = [idOf('a'), idOf('b')];
    await watchOn('w');
    const w = idOf('w');
    // Held by no search this conversation started, and by no watch: it is not looked for.
    await searched({ c: { sticker: 70_000 } }, 'Widget Ultra');
    const c = idOf('c');
    const text = `{price:${a}}{headline:${own}}{price:${w}}{price:${b}}{headline:${theirs}}{price:${c}}`;
    t.script('Widget Pro', { [urlOf('a')]: { read: { title: 'Widget Pro', sticker: 90_000 } } });
    const chat = t.search.start({ input: 'Widget Pro', profileId: A, origin: 'chat' });
    if (!chat.ok) throw new Error(chat.code);
    await t.world.finish(chat.searchRunId);
    t.store.appendUser(A, id, 'hi');
    const refs = { searchRunIds: [chat.searchRunId], proposalIds: [] };
    t.store.appendAssistant(A, id, { text, runId: null, refs });
    expect(pinsAt(1)).toBeNull();
    const none = { kept: false, read: null, judged: null, now: { gone: false } };
    expect(await figures(1)).toEqual([
      { kind: 'price', listingId: a, title: 'Widget Pro', host: 'a.example.ca', ...none },
      { kind: 'headline', searchId: own, offer: null, noneBecause: 'not_kept' },
      { kind: 'price', listingId: w, title: null, host: 'w.example.ca', ...none },
      // Another profile's stay what they were: nothing.
      { kind: 'missing', of: 'price', id: b },
      { kind: 'missing', of: 'headline', id: theirs },
      { kind: 'missing', of: 'price', id: c },
    ]);
  });

  it('another profile’s ids are refused as they were, and pinned by nothing', async () => {
    const theirs = await searched({ b: { sticker: 80_000 } }, 'Widget Pro', B);
    const l = idOf('b');
    for (const text of [`{price:${l}}`, `{headline:${theirs}}`]) {
      const at = await replied(text, l);
      expect(await figures(at)).toEqual([]);
      expect(pinsAt(at)).toEqual(NO_PINS);
      expect(t.runRows().at(-1)).toMatchObject({ detail: { reply_left_out: 'unknown_id' } });
      expect(t.pinsNow(text)).toEqual(NO_PINS);
    }
  });
});

describe('where pins are, and are not', () => {
  it('not in a request to the model, not in what the route answers, and no figure is in one', async () => {
    const first = await searched({ a: { sticker: 90_123 } });
    const l = idOf('a');
    const at = await replied(`{price:${l}} {headline:${first}}`, l);
    await t.ask(id, 'and?', says('Yes.'));
    expect(JSON.stringify(t.requests)).not.toMatch(/pins|observationId/);
    const view = await t.read(id);
    expect(view.messages[at]).toMatchObject({ refs: NO_REFS });
    expect(JSON.stringify(view)).not.toMatch(/pins|observationId/);
    const [row] = t.db.orm
      .select()
      .from(schema.chatMessage)
      .where(eq(schema.chatMessage.seq, at + 1))
      .all();
    expect(JSON.stringify(row?.refs)).toContain('"pins"');
    expect(JSON.stringify(row?.refs)).not.toMatch(/90123|CAD|Widget/);
  });

  it('reading a conversation looks no stored search through', async () => {
    await searched({ a: { sticker: 90_000 }, b: { sticker: 80_000 } });
    const text = [idOf('a'), idOf('b')].map((l) => `{price:${l}}`).join(' ');
    await replied(text, idOf('a'), idOf('b'));
    const [last] = t.db.orm.select().from(schema.searchRun).all();
    if (last === undefined) throw new Error('no search');
    const { id: _, ...copy } = last;
    const count = async () => {
      const selects = vi.spyOn(t.db.orm, 'select');
      await t.read(id);
      const calls = selects.mock.calls.length;
      selects.mockRestore();
      return calls;
    };
    const before = await count();
    for (let i = 0; i < 120; i++) {
      t.db.orm
        .insert(schema.searchRun)
        .values({ ...copy, result: { kind: 'not_started' } })
        .run();
    }
    expect(await count()).toBe(before);
  });

  it('a fixed sentence is pinned to nothing, one in place of a finished reply too', async () => {
    await searched({ a: { sticker: 90_000 } });
    const l = idOf('a');
    const at = await replied('It costs nine dollars.', l);
    expect(pinsAt(at)).toEqual(NO_PINS);
    vi.spyOn(t.store, 'appendAssistant').mockImplementationOnce(() => {
      t.runs.cancel(A, id, t.runs.inProgress(A, id)?.answers ?? 0);
      throw new Error('broken');
    });
    const stopped = await replied(`{price:${l}}`, l);
    expect(t.texts(id).at(-1)).toBe(SENTENCES.cancelled);
    expect(pinsAt(stopped)).toEqual(NO_PINS);
  });

  it('a listing the reply’s own pins do not hold is missing, whatever another reply’s hold', async () => {
    await searched({ a: { sticker: 90_000 } });
    const l = idOf('a');
    await replied(`{price:${l}}`, l);
    t.store.appendUser(A, id, 'and?');
    const said = { text: `{price:${l}}`, runId: null, refs: NO_REFS };
    t.store.appendAssistant(A, id, { ...said, pins: NO_PINS });
    expect(await figures(3)).toEqual([{ kind: 'missing', of: 'price', id: l }]);
  });
});

describe('the store takes no pin that is not true (chat/store.ts)', () => {
  it('an observation of another listing, a search of another profile, a row that is none', async () => {
    const own = await searched({ a: { sticker: 90_000 }, b: { sticker: 80_000 } });
    const theirs = await searched({ c: { sticker: 70_000 } }, 'Widget Pro', B);
    const [a, b] = [idOf('a'), idOf('b')];
    const good = t.pinsNow(`{price:${a}}{price:${b}}{headline:${own}}`);
    const [pinA, pinB] = good.listings;
    const [head] = good.headlines;
    if (!pinA?.judged || !pinB || !head) throw new Error('three pins');
    t.store.appendUser(A, id, 'hi');
    const add = (pins: object) => () =>
      t.store.appendAssistant(A, id, {
        ...{ text: 'x', runId: null, refs: NO_REFS },
        pins: { ...good, ...pins },
      });
    const wrong: object[] = [
      { listings: [{ ...pinA, observationId: pinB.observationId }] },
      { listings: [{ ...pinA, observationId: pinB.observationId, judged: null }], headlines: [] },
      { listings: [{ ...pinA, observationId: 999 }] },
      { listings: [{ ...pinA, judged: { ...pinA.judged, searchId: theirs } }] },
      { listings: [{ ...pinA, judged: { ...pinA.judged, observationId: pinB.observationId } }] },
      { headlines: [{ ...head, searchId: theirs }] },
      { headlines: [{ ...head, searchId: 999 }] },
      { headlines: [{ ...head, offer: { ...pinB, observationId: pinA.observationId } }] },
      { listings: [{ ...pinA, price: CAD(1) }] },
    ];
    for (const pins of wrong) expect(add(pins), JSON.stringify(pins)).toThrow();
    expect(t.texts(id)).toEqual(['hi']);
    expect(add({})()).toMatchObject({ pins: good });
  });

  it('pins of a later shape lose only the pins', async () => {
    const chat = t.search.start({ input: 'Widget Pro', profileId: A, origin: 'chat' });
    if (!chat.ok) throw new Error(chat.code);
    await t.world.finish(chat.searchRunId);
    t.store.appendUser(A, id, 'hi');
    const refs = { searchRunIds: [chat.searchRunId], proposalIds: [], pins: { later: true } };
    const at = new Date(t.world.clock.ms).toISOString();
    t.db.orm
      .insert(schema.chatMessage)
      .values({
        ...{ profileId: A, conversationId: id, seq: 2, author: 'assistant', text: 'Hi.' },
        ...{ createdAt: at, runId: null, refs },
      })
      .run();
    expect(t.store.messages(A, id)?.[1]).toMatchObject({
      refs: { searchRunIds: [chat.searchRunId] },
      pins: null,
    });
  });
});
