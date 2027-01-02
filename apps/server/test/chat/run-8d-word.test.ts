// P2-8d-f30: a person took another product for a listing's ("This is still my product", S§5.8), and that
// word has ended. What the chat carries of a look then holds the listing's own condition, stock and time,
// or none. Through the real sweep over a scripted shop, the real search and watch services, and the run.

import { schema } from '@agentic-dasher/db';
import type { Fetcher, FetcherResult } from '@agentic-dasher/fetch';
import type { Condition } from '@agentic-dasher/shared';
import type { ListingRead } from '@agentic-dasher/sources';
import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { carriedBy, resultsOf } from '../../src/chat/carried.ts';
import {
  CARRIED_MAX_BYTES,
  CARRIED_MORE_BYTES,
  type Carried,
  carriedBytes,
} from '../../src/chat/carried-fit.ts';
import { noteBytes, UNTOLD_MAX_BYTES, type Untold } from '../../src/chat/untold.ts';
import { checkListing } from '../../src/sweep/index.ts';
import { A, urlOf } from './harness.ts';
import { asks, says, Talk } from './run-harness.ts';

const HOUR = 3_600_000;
const URL_ITS = urlOf('shop');
const URL_PLAIN = urlOf('plain');

/** The listing's own product, and two others that the shop puts at its address: sold out and not new. */
const PRODUCTS = {
  own: { id: 900, title: 'Widget Pro', condition: 'new', availability: 'in' },
  other: { id: 700, title: 'Gadget (Refurbished)', condition: 'refurbished', availability: 'out' },
  alike: { id: 300, title: 'Gadget Two', condition: 'new', availability: 'out' },
  third: { id: 500, title: 'Gizmo', condition: 'open_box', availability: 'out' },
} as const;
type Who = keyof typeof PRODUCTS;

// biome-ignore lint/suspicious/noExplicitAny: a parsed record, read freely by the tests
type Sent = any;

class Shop extends Talk {
  id = 0;
  listingId = 0;
  watchId = 0;
  /** What the shop's product endpoint answers with. */
  at: Who = 'own';
  /** Further pages that a search finds. */
  others: Record<string, { read: Partial<ListingRead> }> = {};

  private readonly fetcher: Fetcher = {
    get: async (request): Promise<FetcherResult> => {
      const api = request.rung === 'api' && new URL(request.url).pathname.endsWith('.js');
      const { id, title, availability } = PRODUCTS[this.at];
      const variant = {
        id: id + 1,
        title: 'Default Title',
        option1: 'Default Title',
        price: 5_000,
      };
      const text = JSON.stringify({
        ...{ id, title, handle: 'widget-pro', options: ['Title'] },
        variants: [{ ...variant, sku: `S-${id}`, available: availability === 'in' }],
      });
      const contentType = 'application/json';
      return {
        outcome: { kind: api ? 'ok' : 'not_found', rung: request.rung },
        response: {
          ...{ status: api ? 200 : 404, finalUrl: request.url, setCookies: ['cart_currency=CAD'] },
          ...{ headers: { 'content-type': contentType }, contentType, text },
          body: new TextEncoder().encode(text),
        },
        robots: null,
        closedUntil: null,
      };
    },
  };

  /** A listing that a search found, on a watch, and read once by the sweep. */
  async start(): Promise<void> {
    this.id = await this.open();
    await this.finds('own');
    this.listingId = this.listing(URL_ITS).id;
    this.watchId = this.watches.create(A, { input: URL_ITS }).watch.id;
    await this.watches.runLookup(this.watchId);
    await this.reads('own');
  }

  async reads(who: Who, kind = 'read'): Promise<void> {
    this.at = who;
    await this.world.advance(HOUR);
    const deps = {
      ...{ db: this.db, fetcher: this.fetcher, now: this.world.clock.now, logger: () => {} },
      market: () => ({ country: 'CA', currency: 'CAD', language: 'en' }) as const,
    };
    const { outcome } = await checkListing(deps, this.listingId, { force: true });
    expect(outcome.kind).toBe(kind);
  }

  async says(...calls: Parameters<typeof asks>[0]): Promise<void> {
    await this.world.advance(HOUR);
    await this.ask(this.id, 'and that one?', asks(calls), says('That.'));
  }
  async finds(who: Who): Promise<void> {
    const { id: _, ...read } = PRODUCTS[who];
    this.script('Widget Pro', { [URL_ITS]: { read }, ...structuredClone(this.others) });
    await this.says(['search_products', { query: 'Widget Pro' }]);
  }
  looks = (listingId = this.listingId) => this.says(['get_listing', { listing_id: listingId }]);

  private press(from: Who, to: Who): void {
    const body = { from: String(PRODUCTS[from].id), to: String(PRODUCTS[to].id) };
    expect(this.watches.setProductNumber(A, this.watchId, this.listingId, body).changed).toBe(true);
  }
  /** The shop answers with another product, which is refused, and the person takes it. */
  async takes(to: Who, from: Who = 'own'): Promise<void> {
    await this.reads(to, 'failed');
    await this.world.advance(HOUR);
    this.press(from, to);
  }
  async takesBack(from: Who = 'other'): Promise<void> {
    await this.world.advance(HOUR);
    this.press(from, 'own');
  }

  /** The records that the next message goes with, by the tool. */
  async carried(): Promise<{ readonly name: string; readonly id: string; readonly sent: Sent }[]> {
    this.requests.length = 0;
    await this.ask(this.id, 'and?', says('Ok.'));
    return (this.requests[0]?.messages ?? []).flatMap((m) =>
      m.role === 'tool_result' ? [{ name: m.name, id: m.callId, sent: JSON.parse(m.content) }] : [],
    );
  }
  /**
   * The same of the messages as they stand, each search's record `wider` by this. The list beside them
   * names no id, and says `searches` of the searches.
   */
  direct(wider = 0, searches: Untold['withSearches'] = () => null): Carried {
    const list: Untold = Object.assign(() => null, { withSearches: searches });
    const handles = () => ({ asked_for: 'x'.repeat(wider) });
    return carriedBy(this.db, this.store.messages(A, this.id) ?? [], handles, list).calls;
  }
  async lastLook(): Promise<Sent> {
    return (await this.carried()).findLast((r) => r.name === 'get_listing')?.sent;
  }
}

let t: Shop;
beforeEach(async () => {
  t = new Shop();
  await t.start();
});
afterEach(() => t.dispose());

/** The records among these, as sent. */
const sentIn = (calls: Carried | undefined): Sent[] =>
  resultsOf([...(calls?.values() ?? [])].flat()).map((r) => JSON.parse(r.content));

const timeOfOwn = () => {
  const { listings } = t.watches.get(A, t.watchId);
  return listings.find((l) => l.listingId === t.listingId)?.availabilityAt;
};

/** The ways a word ends, each after a search and the sweep have read the other product under it. */
const ENDS: Record<string, () => Promise<void>> = {
  'taken back': () => t.takesBack(),
  'ended by the first product': () => t.reads('own'),
  'said again, and taken back again': async () => {
    await t.takesBack();
    await t.takes('other');
    await t.reads('other');
    await t.takesBack();
  },
  'one of two, the second on top of the first': async () => {
    await t.takes('third', 'other');
    await t.finds('third');
    await t.reads('third');
    await t.takesBack('third');
  },
};

describe.each(Object.entries(ENDS))('a carried look, once the word is %s', (_, end) => {
  beforeEach(async () => {
    await t.takes('other');
    await t.finds('other');
    await t.reads('other');
  });

  it('holds the stock and time of the listing’s own last read beside its condition', async () => {
    await end();
    await t.looks();
    const look = await t.lastLook();
    expect(look).toMatchObject({
      ...{ cond_then: 'new', availability_then: 'in', availability_read_at: timeOfOwn() },
      watches: [{ watch_id: t.watchId, availability_then: 'in' }],
    });
    expect(look.last_search).toEqual({ search_id: expect.any(Number), trust: 'unverified' });
  });

  it('holds no stock where every read it gave was of the other product', async () => {
    await t.looks();
    const under = await t.lastLook();
    expect(under).toMatchObject({ cond_then: 'refurbished', availability_then: 'out' });
    expect(under.last_search.title_condition).toBe('refurbished');
    await end();
    const look = (await t.carried()).find((r) => r.name === 'get_listing')?.sent;
    expect(look.cond_was).toBe('refurbished');
    expect(look.watches).toEqual([{ watch_id: t.watchId, role: 'tracked' }]);
    expect(JSON.stringify(look)).not.toMatch(/availability|title_condition/);
  });
});

it('keeps what a search read before the word, and leaves out the sweep’s read under it', async () => {
  await t.finds('own');
  const at = new Date(t.world.clock.ms).toISOString();
  await t.takes('other');
  await t.reads('other');
  await t.looks();
  await t.takesBack();
  const look = await t.lastLook();
  expect(look).toMatchObject({ cond_then: 'new', availability_then: 'in' });
  expect(look.availability_read_at <= at).toBe(true);
  // What the search read is the listing's own, and stands whole.
  expect(look.last_search).toMatchObject({ title_condition: null, trust: 'unverified' });
  expect(look.watches).toEqual([{ watch_id: t.watchId, role: 'tracked' }]);
});

it('gives no stock once the watch is deleted and the search’s read was the other’s', async () => {
  await t.takes('other');
  await t.finds('other');
  await t.reads('other');
  await t.takesBack();
  t.watches.archive(A, t.watchId);
  await t.looks();
  const look = await t.lastLook();
  expect(look).toMatchObject({ cond_then: 'new', watches: [] });
  expect(JSON.stringify(look)).not.toContain('availability');
});

it('holds the other product’s stock while the word holds: it is the listing’s', async () => {
  await t.takes('other');
  await t.reads('other');
  await t.finds('other');
  await t.looks();
  expect(await t.lastLook()).toMatchObject({
    ...{ cond_then: 'refurbished', availability_then: 'out' },
    last_search: { title_condition: 'refurbished' },
    watches: [{ availability_then: 'out' }],
  });
});

it('holds it also while a word said again holds, after one that ended', async () => {
  await t.takes('other');
  await t.reads('other');
  const at = timeOfOwn();
  await t.looks();
  const under = await t.lastLook();
  expect(under).toMatchObject({ availability_then: 'out', availability_read_at: at });
  await t.reads('own');
  // Ended by itself: what is left of the look is what its search had read before the word.
  expect((await t.lastLook()).availability_then).toBe('in');
  await t.takes('other');
  await t.reads('other');
  expect(await t.lastLook()).toEqual(under);
  await t.takesBack();
  expect((await t.lastLook()).availability_then).toBe('in');
});

it('clears a look that is cut to a stub of the condition the other’s title stated', async () => {
  await t.takes('other');
  await t.finds('other');
  await t.reads('other');
  await t.looks();
  for (let i = 0; i < 7; i++) {
    t.others[urlOf(`s${i}`)] = { read: { title: `Widget Pro ${'long '.repeat(12)}` } };
  }
  for (let i = 0; i < 6; i++) await t.finds('other');
  const stub = () => sentIn(t.direct()).find((r) => r.listing_id === t.listingId);
  expect(stub()).toMatchObject({
    cut_to_fit: expect.any(String),
    last_search: { title_condition: 'refurbished' },
  });
  await t.takesBack();
  expect(stub()).toHaveProperty('cut_to_fit');
  expect(JSON.stringify(stub())).not.toContain('title_condition');
});

it('leaves a stock whose time is not known as it is: nothing says that it was the other’s', async () => {
  await t.takes('other');
  await t.reads('other');
  await t.looks();
  // As a build before P2-8d-f5 stored it.
  const step = schema.runStep;
  const row = t.db.orm.select().from(step).where(eq(step.toolName, 'get_listing')).get();
  const payload = row?.payload as { content: string };
  const result = JSON.parse(payload.content);
  delete result.last_search.availability_read_at;
  const content = JSON.stringify(result);
  t.db.orm
    .update(step)
    .set({ payload: { ...payload, content } })
    .where(eq(step.id, row?.id ?? 0))
    .run();
  await t.takesBack();
  const look = await t.lastLook();
  expect(look.last_search).toMatchObject({ availability_then: 'in', title_condition: null });
  expect(look.watches).toEqual([{ watch_id: t.watchId, role: 'tracked' }]);
});

it('names conditions by the listing’s own reads, and another listing’s by all of its own', async () => {
  const plain = (condition: Condition) => {
    t.others = { [URL_PLAIN]: { read: { title: 'Widget Pro', condition } } };
  };
  plain('new');
  await t.finds('own');
  await t.takes('other');
  plain('open_box');
  await t.finds('other');
  await t.reads('other');
  await t.takesBack();
  await t.looks();
  const plainId = t.listing(URL_PLAIN).id;
  const records = await t.carried();
  const said = (id: number) =>
    records
      .filter((r) => r.name === 'search_products')
      .flatMap((r) => r.sent.listings.filter((l: Sent) => l.listing_id === id))
      .map(({ cond_then, cond_was }: Sent) => ({ cond_then, cond_was }));
  expect(said(t.listingId)).toEqual([
    { cond_then: 'new' },
    { cond_then: 'new' },
    { cond_was: 'refurbished' },
  ]);
  // Read in the time of the word, which was not said of this one.
  expect(said(plainId)).toEqual([{ cond_was: 'new' }, { cond_then: 'open_box' }]);
  expect(records.at(-1)?.sent.cond_then).toBe('new');
});

it('leaves the other product out also of what is sent where the money is short', async () => {
  await t.takes('other');
  await t.finds('other');
  await t.reads('other');
  await t.looks();
  await t.takesBack();
  await t.looks();
  const all = t.direct();
  const more = [all, all.withoutFacts, all.withoutMore].map((calls) =>
    sentIn(calls).some((r) => 'searches' in r),
  );
  expect(more).toEqual([true, true, false]);
  // With all that was given, without the facts given last, and without what more was given.
  for (const calls of [all, all.withoutFacts, all.withoutMore]) {
    const [under, after] = sentIn(calls).filter((r) => r.search_id === undefined);
    expect(under.cond_was).toBe('refurbished');
    expect(JSON.stringify(under)).not.toMatch(/"out"|title_condition/);
    expect(after.cond_then).toBe('new');
    expect(JSON.stringify(after)).not.toMatch(/"out"|refurbished/);
  }
});

it('takes no row, offer or record from another call by what it leaves out', async () => {
  await t.takes('alike');
  await t.reads('alike');
  for (let i = 0; i < 6; i++) {
    const read = { title: `Widget Pro ${'long '.repeat(4 + i)}`, sticker: 5_000 + i };
    t.others[urlOf(`s${i}`)] = { read };
  }
  for (let i = 0; i < 5; i++) {
    await t.finds('alike');
    await t.looks();
    await t.looks();
  }
  await t.reads('alike');
  // Of a look what stands but for the stock, which is all that goes: this product is new as well.
  const rest = (calls: Carried) =>
    sentIn(calls).map((r) => {
      if (r.search_id !== undefined) return r;
      const { availability_then: _, availability_read_at: __, last_search, watches, ...its } = r;
      return { ...its, watches: watches?.length, search: last_search?.search_id };
    });
  const widths = Array.from({ length: 60 }, (_, i) => 10 * i);
  const under = widths.map((wider) => t.direct(wider));
  await t.takesBack('alike');
  const after = widths.map((wider) => t.direct(wider));
  expect(after.map(rest)).toEqual(under.map(rest));
  const text = (all: readonly Carried[]) => JSON.stringify(all.map(sentIn));
  expect(text(under)).toContain('cut_to_fit');
  expect(text(under)).toContain('availability_read_at');
  expect(text(after)).not.toContain('availability_read_at');
});

// P2-W4a: the list was made before those words were taken out of the looks, and the facts given last
// filled the room beside it. Made again for the request, it grew by what the words had left.
it('keeps the calls and the list, made again for the request, within 20 KiB', async () => {
  const most = CARRIED_MAX_BYTES + CARRIED_MORE_BYTES;
  await t.takes('other');
  await t.reads('other');
  for (let i = 0; i < 6; i++) {
    t.others[urlOf(`s${i}`)] = { read: { title: `Widget Pro ${'long '.repeat(4 + i)}` } };
  }
  for (let i = 0; i < 5; i++) {
    await t.finds('other');
    await t.looks();
    await t.looks();
  }
  await t.takesBack();
  /** All that the list may take: its own 4 KiB, or what these calls leave. */
  const list = (_: unknown, calls: Carried) => {
    const n = Math.min(UNTOLD_MAX_BYTES, most - carriedBytes(calls)) - noteBytes('');
    return n > 0 ? 'x'.repeat(n) : null;
  };
  const sizes = Array.from({ length: 30 }, (_, i) => {
    const calls = t.direct(20 * i, list);
    // As the request has it: made for the calls without the facts given last (first-call.ts).
    return carriedBytes(calls) + noteBytes(list(null, calls.withoutFacts ?? calls));
  });
  expect(sizes.filter((n) => n > most)).toEqual([]);
  expect(Math.max(...sizes)).toBe(most);
});
