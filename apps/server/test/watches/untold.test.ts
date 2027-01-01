// What a watch's view says of a watch that is active and still quiet (S§5.8 "The view", P2-W3a): no
// shop that can be read at the moment, a drop the rule finds and does not tell, and the drop rule
// that comes back where no other is left. The real routes, store and sweep on temporary SQLite
// files; the reads and the clock are scripted.
import { schema } from '@agentic-dasher/db';
import type { WatchDetail, WatchView } from '@agentic-dasher/shared';
import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { checkListing } from '../../src/sweep/index.ts';
import { createWatchRoutes, createWatchService } from '../../src/watches/index.ts';
import {
  CA,
  Clock,
  depsOf,
  eventsOf,
  follow,
  insertListing,
  insertStore,
  insertWatch,
  listingRow,
  MIN,
  PROFILE,
  readOf,
  resultOf,
  type Scripted,
  TempDb,
} from '../sweep/harness.ts';

type Read = NonNullable<Parameters<typeof readOf>[0]>;
const DAY = 24 * 60 * MIN;
const cad = (amountMinor: number) => ({ amountMinor, currency: 'CAD' as const });

let tmp: TempDb;
let clock: Clock;
let app: ReturnType<typeof createWatchRoutes>;

beforeEach(() => {
  tmp = new TempDb();
  clock = new Clock();
  const watches = createWatchService({ db: tmp.db, now: clock.now, market: () => CA });
  app = createWatchRoutes({
    ...{ db: tmp.db, watches, refresh: () => ({ runId: 1, joined: false }) },
  });
});
afterEach(() => tmp.dispose());

async function call(method: string, path: string, body?: object) {
  const res = await app.request(path, {
    method,
    headers: { 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const json = await res.json();
  expect(res.status, JSON.stringify(json)).toBeLessThan(300);
  return json;
}
const detail = async (id: number) => (await call('GET', `/watches/${id}`)) as WatchDetail;
const save = async (id: number, body: object) =>
  ((await call('PATCH', `/watches/${id}`, body)) as { watch: WatchView }).watch;
const listed = async (id: number) =>
  ((await call('GET', '/watches')) as { watches: WatchView[] }).watches.find((w) => w.id === id);

/** A watch whose person chose each of its `shops` listings, so that no condition holds its alerts. */
function watched(shops = 1, rules: Record<string, unknown> = {}) {
  const watch = insertWatch(tmp.db, clock, { rules });
  const ids = Array.from({ length: shops }, () => {
    const storeId = insertStore(tmp.db);
    const id = insertListing(tmp.db, clock, { storeId, condition: 'unknown' });
    follow(tmp.db, watch, id);
    return id;
  });
  return { watch, id: ids[0] as number, ids };
}
async function fails(id: number, n: number, fail: Extract<Scripted, { fail: unknown }>['fail']) {
  for (let i = 0; i < n; i++) {
    clock.advance(DAY);
    const deps = depsOf(tmp, clock, async () => resultOf({ fail }));
    expect((await checkListing(deps, id, { force: true }))?.outcome.kind).toBe('failed');
  }
}
/** Reads the page `n` times, and gives why the last read sent no drop alert; undefined where it did. */
async function read(id: number, condition: Read['condition'], sticker: number, n = 1) {
  let silence: string | null | undefined;
  for (let i = 0; i < n; i++) {
    clock.advance(30 * MIN);
    const made = readOf({ condition, sticker });
    const result = { kind: 'read' as const, read: made, candidates: made.candidates, methods: [] };
    const deps = depsOf(tmp, clock, async () => result);
    const checked = await checkListing(deps, id, { force: true });
    const outcome = checked?.outcome;
    silence = outcome?.kind === 'read' ? outcome.evaluations[0]?.price?.silence : undefined;
  }
  return silence;
}

describe('a watch none of whose shops can be read', () => {
  const unread = async (watch: number) => {
    const shown = await listed(watch);
    expect((await detail(watch)).watch.noShopReadable).toBe(shown?.noShopReadable);
    return shown?.noShopReadable;
  };

  it('is said from the third failed read in a row, until one is read', async () => {
    const { watch, id } = watched();
    expect(await unread(watch)).toBe(false);
    await read(id, 'new', 10_000);
    await fails(id, 2, 'wall');
    expect(await unread(watch)).toBe(false);
    await fails(id, 1, 'wall');
    expect(await unread(watch)).toBe(true);
    expect(await listed(watch)).toMatchObject({ status: 'active', alerts: { can: true } });
    await read(id, 'new', 10_000);
    expect(await unread(watch)).toBe(false);
  });

  it('is not said while one shop can be read', async () => {
    const { watch, ids } = watched(2);
    await fails(ids[0] as number, 4, 'wall');
    expect(await unread(watch)).toBe(false);
    await fails(ids[1] as number, 3, 'network_error');
    expect(await unread(watch)).toBe(true);
  });

  it('counts a page confirmed gone for neither: the mark for that stands', async () => {
    const { watch, ids } = watched(2);
    const [gone, other] = ids as [number, number];
    await fails(gone, 3, 'not_found');
    expect(listingRow(tmp.db, gone)?.goneAt).not.toBeNull();
    expect(await unread(watch)).toBe(false);
    await fails(other, 3, 'wall');
    expect(await unread(watch)).toBe(true);
    const alone = watched();
    await fails(alone.id, 3, 'not_found');
    expect(await unread(alone.watch)).toBe(false);
  });

  it('is not said of a watch that is paused, or that follows nothing', async () => {
    const { watch, id } = watched();
    await fails(id, 3, 'wall');
    await save(watch, { paused: true });
    expect(await unread(watch)).toBe(false);
    expect(await unread(watched(0).watch)).toBe(false);
  });
});

describe('a drop the rule finds and does not tell, as the page changed what it sells', () => {
  const untold = async (watch: number) => (await detail(watch)).listings[0]?.dropNotTold;

  it.each([
    ['new', 'refurbished'],
    ['used', 'new'],
  ] as const)('from %s to %s: the view has the price and what it fell from', async (was, now) => {
    const { watch, id } = watched();
    await read(id, was, 30_000, 4);
    expect(await untold(watch)).toBeNull();
    // One read more confirms a drop; until then the rule finds none.
    expect(await read(id, now, 20_000)).not.toBe('never_dearer_in_condition');
    expect(await read(id, now, 20_000)).toBe('never_dearer_in_condition');
    expect(await untold(watch)).toEqual({ price: cad(20_000), from: cad(30_000) });
    const shown = await detail(watch);
    expect(shown.listings[0]?.condition).toBe(now);
    expect(shown.watch.alerts).toEqual({ can: true });
    expect(eventsOf(tmp.db)).toEqual([]);
  });

  it('says it for as long as the sweep holds it: a further fall is told', async () => {
    const { watch, id } = watched();
    await read(id, 'new', 30_000, 4);
    await read(id, 'refurbished', 20_000, 2);
    expect(await untold(watch)).not.toBeNull();
    await read(id, 'refurbished', 15_000, 2);
    expect(eventsOf(tmp.db).length).toBeGreaterThan(0);
    expect(await untold(watch)).toBeNull();
  });

  it('ends with the drop, once the new price is the usual one', async () => {
    const { watch, id } = watched();
    await read(id, 'new', 30_000, 4);
    await read(id, 'refurbished', 20_000, 8);
    expect(await untold(watch)).toBeNull();
    expect(eventsOf(tmp.db)).toEqual([]);
  });

  it('ends with the window of the reads it is judged by', async () => {
    const { watch, id } = watched();
    await read(id, 'new', 30_000, 4);
    await read(id, 'refurbished', 20_000, 2);
    expect(await untold(watch)).not.toBeNull();
    clock.advance(31 * DAY);
    expect(await untold(watch)).toBeNull();
  });

  it('none for a read that an alert was recorded of, when its dearer read has left the window', async () => {
    const at = { profileId: PROFILE, type: 'ntfy' as const, config: {}, secretEnc: null };
    const phone = tmp.db.orm
      .insert(schema.channel)
      .values({ ...at, name: 'Phone', createdAt: clock.iso(), disabledAt: null, removedAt: null })
      .returning()
      .get();
    const { watch, id } = watched();
    await read(id, 'new', 30_000);
    clock.advance(20 * DAY);
    await read(id, 'used', 30_000, 4);
    await read(id, 'new', 20_000, 2);
    expect(eventsOf(tmp.db)).toHaveLength(1);
    // The phone refused it for good, so it stands in no later alert's way.
    tmp.db.orm
      .update(schema.delivery)
      .set({ state: 'failed', outcome: 'failed', attempts: 1, nextAttemptAt: null })
      .where(eq(schema.delivery.channelId, phone.id))
      .run();
    clock.advance(11 * DAY);
    expect(await untold(watch)).toBeNull();
  });

  it('none for a drop of the same goods, for one a target tells, and on a paused watch', async () => {
    const same = watched();
    await read(same.id, 'new', 30_000, 4);
    await read(same.id, 'new', 20_000, 2);
    expect(await untold(same.watch)).toBeNull();
    const target = watched(1, { targetPrice: cad(25_000), dropBasisPoints: 500 });
    await read(target.id, 'new', 30_000, 4);
    await read(target.id, 'refurbished', 20_000, 2);
    expect(await untold(target.watch)).toBeNull();
    const paused = watched();
    await read(paused.id, 'new', 30_000, 4);
    await read(paused.id, 'refurbished', 20_000, 2);
    await save(paused.watch, { paused: true });
    expect(await untold(paused.watch)).toBeNull();
  });
});

describe('the drop emptied in the form', () => {
  const EMPTIED = { restock: false, dropBasisPoints: null, targetPrice: null };

  it.each([
    ['a target', { ...EMPTIED, targetPrice: cad(5_000) }],
    ['the restock alert', { ...EMPTIED, restock: true }],
  ])('stays off beside %s, and a drop then sends nothing', async (_name, rules) => {
    const { watch, id } = watched();
    expect((await save(watch, rules)).rules).toEqual(rules);
    await read(id, 'new', 30_000, 4);
    await read(id, 'new', 20_000, 3);
    expect(eventsOf(tmp.db)).toEqual([]);
    expect((await detail(watch)).watch.rules).toEqual(rules);
  });

  it('with no other rule on is the default of 5% again, and the answer says so', async () => {
    const { watch } = watched();
    expect((await save(watch, EMPTIED)).rules).toEqual({ ...EMPTIED, dropBasisPoints: 500 });
  });
});

it('the views write nothing of what is sent', async () => {
  const { watch, id } = watched();
  await read(id, 'new', 30_000, 4);
  await read(id, 'new', 20_000, 2);
  await read(id, 'refurbished', 10_000, 2);
  const rows = () => [
    eventsOf(tmp.db),
    tmp.db.orm.select().from(schema.delivery).all(),
    tmp.db.orm.select().from(schema.watch).all(),
  ];
  const before = rows();
  expect(before[0]).not.toEqual([]);
  await detail(watch);
  await listed(watch);
  expect(rows()).toEqual(before);
});
