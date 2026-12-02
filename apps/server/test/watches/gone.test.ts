// What a watch does about a gone product page (S§5.8 "Gone listings", the owner's ruling of
// 2026-11-29): the sweep confirms it (two gone reads an hour apart), then the watch's lookup looks
// for the product again, on the same store first, never adding the blocked page back; the person
// can unblock it. And the duplicate lookup PR 48's check found: `POST /watches` and the
// `watch-lookup` job ran the same queued lookup at once. Discovery and reads are scripted.
import { schema } from '@agentic-dasher/db';
import type { WatchDetail, WatchListingView, WatchView } from '@agentic-dasher/shared';
import { and, eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CODE_ONLY_VERSIONS, identityOf } from '../../src/sweep/identity.ts';
import { checkListing } from '../../src/sweep/index.ts';
import {
  type Candidate,
  createWatchRoutes,
  createWatchService,
  type Discover,
  type DiscoverRequest,
} from '../../src/watches/index.ts';
import {
  CA,
  Clock,
  checkRow,
  depsOf,
  follow,
  insertListing,
  insertStore,
  insertWatch,
  listingRow,
  MIN,
  PROFILE,
  readOf,
  Script,
  TempDb,
  watchRow,
} from '../sweep/harness.ts';

const LINK = 'https://shop.example.ca/products/acme-zx100';
const MOVED = 'https://shop.example.ca/products/acme-zx100-2027';
const ELSEWHERE = 'https://other.example.ca/products/zx100';

const result = (url: string, host: string, title = 'Acme ZX100'): Candidate => ({
  url,
  storeHost: host,
  marketPrefix: '',
  title,
  brand: 'Acme',
  mpn: 'ZX100',
  sku: null,
  gtin: null,
  variant: {},
});

let tmp: TempDb;
let clock: Clock;
let script: Script;
let asked: DiscoverRequest[];
let answer: Candidate[];
let discover: Discover | undefined;
let service: ReturnType<typeof createWatchService>;
let app: ReturnType<typeof createWatchRoutes>;
let due: number;

function build() {
  service = createWatchService({
    db: tmp.db,
    now: clock.now,
    market: () => CA,
    onListingsDue: () => {
      due += 1;
    },
    ...(discover ? { discover } : {}),
  });
  app = createWatchRoutes({
    db: tmp.db,
    watches: service,
    refresh: () => ({ runId: 1, joined: false }),
  });
}

beforeEach(() => {
  tmp = new TempDb();
  clock = new Clock();
  script = new Script();
  asked = [];
  answer = [];
  due = 0;
  discover = async (request) => {
    asked.push(request);
    return answer;
  };
  build();
});
afterEach(() => tmp.dispose());

async function post(path: string, body: unknown = {}) {
  const res = await app.request(path, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  return { status: res.status, json: (await res.json()) as Record<string, unknown> };
}

async function detail(watchId: number): Promise<WatchDetail> {
  const res = await app.request(`/watches/${watchId}`);
  return (await res.json()) as WatchDetail;
}

function linksOf(watchId: number) {
  const { watchListing: wl, listing } = schema;
  return tmp.db.orm
    .select({ url: listing.urlCanonical, role: wl.role, addedBy: wl.addedBy })
    .from(wl)
    .innerJoin(listing, eq(listing.id, wl.listingId))
    .where(eq(wl.watchId, watchId))
    .orderBy(wl.id)
    .all();
}

/** A link watch on LINK whose listing has read a title (the first read adopts it). */
async function linkWatch(): Promise<{ watchId: number; listingId: number }> {
  const r = await post('/watches', { input: LINK });
  expect(r.status).toBe(201);
  const watchId = (r.json.watch as WatchView).id;
  const listingId = (await detail(watchId)).listings[0]?.listingId as number;
  tmp.db.orm
    .update(schema.listing)
    .set({ title: 'Acme ZX100' })
    .where(eq(schema.listing.id, listingId))
    .run();
  return { watchId, listingId };
}

const DAY = 24 * 60 * MIN;
/** A week after now: when a gone listing confirmed now is read again. */
const weekAfter = (ms: number) => new Date(ms + 7 * DAY).toISOString();

/** The sweep confirms the listing gone: three scripted 404 reads spanning a day. */
async function confirmGone(listingId: number) {
  const url = listingRow(tmp.db, listingId)?.urlCanonical as string;
  for (const minutes of [30, 12 * 60, 12 * 60]) {
    clock.advance(minutes * MIN);
    script.push(url, { fail: 'not_found' });
    await checkListing(depsOf(tmp, clock, script.read), listingId, { force: true });
  }
  expect(listingRow(tmp.db, listingId)?.goneAt).toBe(clock.iso());
}

/** One read of the listing that states this title and these identifiers (the read adopts the title). */
async function readIdentity(
  listingId: number,
  title: string,
  identifiers: { brand?: string; mpn?: string; gtin?: string },
) {
  clock.advance(30 * MIN);
  const read = readOf({
    title,
    identifiers: {
      brand: identifiers.brand ?? null,
      mpn: identifiers.mpn ?? null,
      gtin: identifiers.gtin ?? null,
      sku: null,
      externalId: null,
    },
  });
  const r = await checkListing(
    depsOf(tmp, clock, async () => ({ kind: 'read', read, methods: [], candidates: [] })),
    listingId,
    { force: true },
  );
  expect(r.outcome.kind).toBe('read');
}

function identityFor(watchId: number, url: string) {
  const l = tmp.db.orm
    .select()
    .from(schema.listing)
    .where(eq(schema.listing.urlCanonical, url))
    .get();
  const store = tmp.db.orm
    .select()
    .from(schema.store)
    .where(eq(schema.store.id, l?.storeId as number))
    .get();
  const link = tmp.db.orm
    .select()
    .from(schema.watchListing)
    .where(
      and(
        eq(schema.watchListing.watchId, watchId),
        eq(schema.watchListing.listingId, l?.id as number),
      ),
    )
    .get();
  const watch = watchRow(tmp.db, watchId);
  if (!l || !store || !link || !watch) throw new Error('rows expected');
  return identityOf(tmp.db, { watch, link, listing: l, store, versions: CODE_ONLY_VERSIONS });
}

/** A gate a scripted discovery waits on, to hold a lookup run open. */
function gated(candidates: () => Candidate[]) {
  let release: () => void = () => {};
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const state = { calls: 0 };
  discover = async (request) => {
    asked.push(request);
    state.calls += 1;
    await gate;
    return candidates();
  };
  build();
  return { release: () => release(), state };
}

describe('a link watch whose page is confirmed gone', () => {
  it('looks for the product by its last title, its own store first, never adding the page back', async () => {
    const { watchId, listingId } = await linkWatch();
    await confirmGone(listingId);
    expect(watchRow(tmp.db, watchId)?.lookupState).toBe('queued');

    // The store's search still lists the gone page; the product moved to a new URL there.
    answer = [
      result(LINK, 'shop.example.ca'),
      result(MOVED, 'shop.example.ca'),
      result(ELSEWHERE, 'other.example.ca'),
    ];
    expect(await service.runDueLookups(new AbortController().signal)).toEqual({
      attempted: 1,
      done: 1,
    });
    expect(asked).toHaveLength(1);
    expect(asked[0]).toMatchObject({
      name: 'Acme ZX100',
      preferStores: [{ host: 'shop.example.ca', marketPrefix: '' }],
    });
    expect(asked[0]?.isBlocked?.(LINK)).toBe(true);
    expect(asked[0]?.isBlocked?.(`${LINK}?utm_source=x`)).toBe(true);
    expect(asked[0]?.isBlocked?.(MOVED)).toBe(false);

    // The gone listing stays as it was (followed, not read); the others are new listings.
    expect(linksOf(watchId)).toEqual([
      { url: LINK, role: 'tracked', addedBy: 'user' },
      { url: MOVED, role: 'tracked', addedBy: 'discovery' },
      { url: ELSEWHERE, role: 'tracked', addedBy: 'discovery' },
    ]);
    // Read again once a week, not before.
    expect(checkRow(tmp.db, listingId)?.nextCheckAt).toBe(weekAfter(clock.ms));
    expect(watchRow(tmp.db, watchId)).toMatchObject({ lookupState: 'done', lookupDueAt: null });

    // Judged by the matcher against the gone listing's title, under the watch's own key: the
    // replacement is confirmed for this watch, so it may alert.
    expect(identityFor(watchId, MOVED)).toMatchObject({ confirmed: true, relation: 'exact' });
  });

  it("judges a replacement by the gone listing's identifiers, not its title alone", async () => {
    const { watchId, listingId } = await linkWatch();
    await readIdentity(listingId, 'Acme ZX100', { brand: 'Acme', gtin: '036000291452' });
    await confirmGone(listingId);
    // Same title, another barcode: a different product, which the title alone cannot tell.
    answer = [{ ...result(MOVED, 'shop.example.ca'), mpn: null, gtin: '012345678905' }];
    await service.runDueLookups(new AbortController().signal);
    expect(asked[0]).toMatchObject({ name: 'Acme ZX100' });
    expect(linksOf(watchId)).toEqual([
      { url: LINK, role: 'tracked', addedBy: 'user' },
      { url: MOVED, role: 'candidate', addedBy: 'discovery' },
    ]);
    expect(identityFor(watchId, MOVED)).toMatchObject({ confirmed: false });
  });

  it("re-judges a link watch's replacement on its own reads: a page of another model is demoted", async () => {
    const { watchId, listingId } = await linkWatch();
    await readIdentity(listingId, 'Acme ZX100', { brand: 'Acme', mpn: 'ZX100' });
    await confirmGone(listingId);
    answer = [result(MOVED, 'shop.example.ca')];
    await service.runDueLookups(new AbortController().signal);
    expect(identityFor(watchId, MOVED)).toMatchObject({ confirmed: true, relation: 'exact' });
    // Its page says it is another part number.
    const moved = tmp.db.orm
      .select()
      .from(schema.listing)
      .where(eq(schema.listing.urlCanonical, MOVED))
      .get()?.id as number;
    await readIdentity(moved, 'Acme ZX100', { brand: 'Acme', mpn: 'ZX200' });
    expect(identityFor(watchId, MOVED)).toMatchObject({ confirmed: false });
  });

  it('shows the listing gone and blocked, read once a week, also after the watch is paused and resumed', async () => {
    const { watchId, listingId } = await linkWatch();
    await confirmGone(listingId);
    const weekly = weekAfter(clock.ms);
    const view = (await detail(watchId)).listings[0] as WatchListingView;
    expect(view).toMatchObject({
      listingId,
      gone: { at: clock.iso(), reason: 'not_found' },
      blocked: true,
      nextCheckAt: weekly,
    });
    const patch = (paused: boolean) =>
      app.request(`/watches/${watchId}`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ paused }),
      });
    await patch(true);
    expect(checkRow(tmp.db, listingId)?.nextCheckAt).toBeNull();
    clock.advance(MIN);
    await patch(false);
    expect(checkRow(tmp.db, listingId)?.nextCheckAt).toBe(weekly);
    // A person's "track" does not make it due sooner: it is gone until it answers or is unblocked.
    await post(`/watches/${watchId}/listings/${listingId}/track`);
    expect(checkRow(tmp.db, listingId)?.nextCheckAt).toBe(weekly);
  });

  it('unblock: the page is read again, due now, and this watch may add it back', async () => {
    const { watchId, listingId } = await linkWatch();
    await confirmGone(listingId);
    clock.advance(MIN);
    const before = due;
    const r = await post(`/watches/${watchId}/listings/${listingId}/unblock`);
    expect(r.status).toBe(200);
    expect(r.json.listing).toMatchObject({ listingId, gone: null, blocked: false });
    expect(listingRow(tmp.db, listingId)?.goneAt).toBeNull();
    expect(checkRow(tmp.db, listingId)).toMatchObject({
      nextCheckAt: clock.iso(),
      goneSince: null,
      goneReason: null,
    });
    expect(tmp.db.orm.select().from(schema.watchBlockedUrl).all()).toEqual([]);
    expect(due).toBe(before + 1);
    // Idempotent, and only for a listing of this watch.
    expect((await post(`/watches/${watchId}/listings/${listingId}/unblock`)).status).toBe(200);
    expect((await post(`/watches/${watchId}/listings/999/unblock`)).status).toBe(404);
  });

  it('a new watch on a gone page follows it as gone, blocks it and looks for the product at once', async () => {
    const { watchId, listingId } = await linkWatch();
    await confirmGone(listingId);
    await app.request(`/watches/${watchId}`, { method: 'DELETE' });
    answer = [result(LINK, 'shop.example.ca'), result(MOVED, 'shop.example.ca')];
    const r = await post('/watches', { input: LINK });
    expect(r.status).toBe(201);
    const fresh = (r.json.watch as WatchView).id;
    expect(fresh).not.toBe(watchId);
    expect(linksOf(fresh)).toEqual([
      { url: LINK, role: 'tracked', addedBy: 'user' },
      { url: MOVED, role: 'tracked', addedBy: 'discovery' },
    ]);
    expect(asked).toHaveLength(1);
    expect(checkRow(tmp.db, listingId)?.nextCheckAt).toBe(weekAfter(clock.ms));
    const view = (await detail(fresh)).listings[0] as WatchListingView;
    expect(view).toMatchObject({ listingId, blocked: true, gone: { reason: 'not_found' } });
  });

  it('with no product name and no discovery source, the lookup fails and says why', async () => {
    discover = undefined;
    build();
    const r = await post('/watches', { input: LINK });
    const watchId = (r.json.watch as WatchView).id;
    const listingId = (await detail(watchId)).listings[0]?.listingId as number;
    await confirmGone(listingId);
    await service.runDueLookups(new AbortController().signal);
    expect(watchRow(tmp.db, watchId)).toMatchObject({ lookupState: 'failed' });
    discover = async (request) => {
      asked.push(request);
      return answer;
    };
    build();
    tmp.db.orm
      .update(schema.watch)
      .set({ lookupState: 'queued', lookupDueAt: clock.iso(), lookupError: null })
      .where(eq(schema.watch.id, watchId))
      .run();
    await service.runLookup(watchId);
    // The listing never read a title: there is no name to look for.
    expect(asked).toEqual([]);
    expect(watchRow(tmp.db, watchId)).toMatchObject({
      lookupState: 'failed',
      lookupError:
        'the gone listing never read a product name to look for; paste a name or another link',
    });
  });
});

describe('a name watch whose discovered listing is confirmed gone', () => {
  it('searches its store first again and does not add the gone page back', async () => {
    answer = [result(LINK, 'shop.example.ca')];
    const r = await post('/watches', { input: 'Acme ZX100' });
    const watchId = (r.json.watch as WatchView).id;
    expect(linksOf(watchId)).toEqual([{ url: LINK, role: 'tracked', addedBy: 'discovery' }]);
    const listingId = (await detail(watchId)).listings[0]?.listingId as number;
    await confirmGone(listingId);
    answer = [result(LINK, 'shop.example.ca'), result(ELSEWHERE, 'other.example.ca')];
    await service.runDueLookups(new AbortController().signal);
    expect(asked).toHaveLength(2);
    expect(asked[1]).toMatchObject({
      name: 'Acme ZX100',
      preferStores: [{ host: 'shop.example.ca', marketPrefix: '' }],
    });
    expect(linksOf(watchId)).toEqual([
      { url: LINK, role: 'tracked', addedBy: 'discovery' },
      { url: ELSEWHERE, role: 'tracked', addedBy: 'discovery' },
    ]);
    expect(checkRow(tmp.db, listingId)?.nextCheckAt).toBe(weekAfter(clock.ms));
  });

  it('a confirmation while its lookup is running queues the lookup again once that run ends', async () => {
    answer = [result(LINK, 'shop.example.ca')];
    const r = await post('/watches', { input: 'Acme ZX100' });
    const watchId = (r.json.watch as WatchView).id;
    const listingId = (await detail(watchId)).listings[0]?.listingId as number;
    // Its re-discovery is running, held in discovery, when the sweep confirms the listing gone.
    const gate = gated(() => [result(LINK, 'shop.example.ca')]);
    tmp.db.orm
      .update(schema.watch)
      .set({ lookupState: 'queued', lookupDueAt: clock.iso() })
      .where(eq(schema.watch.id, watchId))
      .run();
    const running = service.runLookup(watchId);
    await vi.waitFor(() => {
      if (gate.state.calls !== 1) throw new Error('discovery not reached yet');
    });
    expect(asked.at(-1)?.preferStores).toBeUndefined();
    await confirmGone(listingId);
    gate.release();
    await running;
    expect(watchRow(tmp.db, watchId)).toMatchObject({
      lookupState: 'queued',
      lookupDueAt: clock.iso(),
      lookupAttempts: 0,
    });
    // The next run sees the gone listing: its store first, its page blocked.
    expect(await service.runDueLookups(new AbortController().signal)).toMatchObject({
      attempted: 1,
    });
    expect(asked.at(-1)).toMatchObject({
      preferStores: [{ host: 'shop.example.ca', marketPrefix: '' }],
    });
    expect(asked.at(-1)?.isBlocked?.(LINK)).toBe(true);
    expect(watchRow(tmp.db, watchId)).toMatchObject({ lookupState: 'done', lookupDueAt: null });
  });

  it('pausing while its lookup is running leaves it due at once when the watch resumes', async () => {
    const gate = gated(() => [result(LINK, 'shop.example.ca')]);
    const created = service.create(PROFILE, { input: 'Acme ZX100' });
    const id = created.watch.id;
    const running = service.runLookup(id);
    await vi.waitFor(() => {
      if (gate.state.calls !== 1) throw new Error('discovery not reached yet');
    });
    service.update(PROFILE, id, { paused: true });
    gate.release();
    expect(await running).toBe(false);
    expect(watchRow(tmp.db, id)).toMatchObject({ lookupState: 'queued', lookupDueAt: clock.iso() });
    clock.advance(MIN);
    service.update(PROFILE, id, { paused: false });
    expect(await service.runDueLookups(new AbortController().signal)).toEqual({
      attempted: 1,
      done: 1,
    });
  });

  it("another watch's discovery skips a page that is gone, without blocking it for that watch", async () => {
    answer = [result(LINK, 'shop.example.ca')];
    const first = (await post('/watches', { input: 'Acme ZX100' })).json.watch as WatchView;
    const listingId = (await detail(first.id)).listings[0]?.listingId as number;
    await confirmGone(listingId);
    answer = [result(LINK, 'shop.example.ca'), result(ELSEWHERE, 'other.example.ca')];
    const second = (await post('/watches', { input: 'Acme ZX100 printer' })).json
      .watch as WatchView;
    expect(linksOf(second.id).map((l) => l.url)).toEqual([ELSEWHERE]);
    expect(
      tmp.db.orm
        .select()
        .from(schema.watchBlockedUrl)
        .where(eq(schema.watchBlockedUrl.watchId, second.id))
        .all(),
    ).toEqual([]);
  });
});

/** Another listing of LINK's page, for the variant `key` (`#variant=`), followed by the watch. */
function variantListing(watchId: number, key: string): number {
  const store = tmp.db.orm
    .select()
    .from(schema.store)
    .where(eq(schema.store.host, 'shop.example.ca'))
    .get();
  const storeId = store?.id ?? insertStore(tmp.db, { host: 'shop.example.ca' });
  const listingId = insertListing(tmp.db, clock, {
    storeId,
    url: `${LINK}#variant=${encodeURIComponent(key)}`,
  });
  follow(tmp.db, watchId, listingId);
  return listingId;
}

describe('blocks and unblocks across watches and variants', () => {
  it("one watch's unblock reads the page again for every watch: none keeps a block on it", async () => {
    const { watchId: a, listingId } = await linkWatch();
    answer = [result(LINK, 'shop.example.ca')];
    const b = ((await post('/watches', { input: 'Acme ZX100' })).json.watch as WatchView).id;
    expect(linksOf(b)).toEqual([{ url: LINK, role: 'tracked', addedBy: 'discovery' }]);
    await confirmGone(listingId);
    expect((await detail(b)).listings[0]).toMatchObject({
      blocked: true,
      gone: { reason: 'not_found' },
    });

    clock.advance(MIN);
    await post(`/watches/${a}/listings/${listingId}/unblock`);
    expect(tmp.db.orm.select().from(schema.watchBlockedUrl).all()).toEqual([]);
    for (const w of [a, b]) {
      expect((await detail(w)).listings[0], `watch ${w}`).toMatchObject({
        listingId,
        gone: null,
        blocked: false,
        nextCheckAt: clock.iso(),
      });
    }
    // B's lookups may add the page again.
    const isBlocked = tmp.db.orm
      .select()
      .from(schema.watchBlockedUrl)
      .where(eq(schema.watchBlockedUrl.watchId, b))
      .all();
    expect(isBlocked).toEqual([]);
  });

  it('two listings of one page (two variants) keep a block each; unblocking one leaves the other', async () => {
    const { watchId } = await linkWatch();
    const first = variantListing(watchId, 'sku:A');
    const second = variantListing(watchId, 'sku:B');
    await confirmGone(first);
    await confirmGone(second);
    const rows = tmp.db.orm
      .select({
        listingId: schema.watchBlockedUrl.listingId,
        url: schema.watchBlockedUrl.urlCanonical,
      })
      .from(schema.watchBlockedUrl)
      .where(eq(schema.watchBlockedUrl.watchId, watchId))
      .all();
    expect(rows).toEqual([
      { listingId: first, url: LINK },
      { listingId: second, url: LINK },
    ]);
    await post(`/watches/${watchId}/listings/${first}/unblock`);
    const views = (await detail(watchId)).listings;
    expect(views.find((l) => l.listingId === first)).toMatchObject({ gone: null, blocked: false });
    expect(views.find((l) => l.listingId === second)).toMatchObject({
      gone: { reason: 'not_found' },
      blocked: true,
    });
    expect(listingRow(tmp.db, second)?.goneAt).not.toBeNull();
  });

  it("a gone variant listing's page is not added back by another watch as the bare page", async () => {
    const holder = insertWatch(tmp.db, clock);
    const variant = variantListing(holder, 'sku:B');
    await confirmGone(variant);
    answer = [result(LINK, 'shop.example.ca'), result(ELSEWHERE, 'other.example.ca')];
    const other = ((await post('/watches', { input: 'Acme ZX100' })).json.watch as WatchView).id;
    expect(linksOf(other).map((l) => l.url)).toEqual([ELSEWHERE]);
  });
});

describe('a product page the reads were redirected to (moved)', () => {
  it("is offered on the watch's next lookup as a candidate; the old page stays tracked", async () => {
    const { watchId, listingId } = await linkWatch();
    tmp.db.orm
      .update(schema.listingCheck)
      .set({ movedTo: MOVED })
      .where(eq(schema.listingCheck.listingId, listingId))
      .run();
    tmp.db.orm
      .update(schema.watch)
      .set({ lookupState: 'queued', lookupDueAt: clock.iso() })
      .where(eq(schema.watch.id, watchId))
      .run();
    await service.runLookup(watchId);
    // No title of its own: the matcher cannot confirm it, so it waits for the person.
    expect(linksOf(watchId)).toEqual([
      { url: LINK, role: 'tracked', addedBy: 'user' },
      { url: MOVED, role: 'candidate', addedBy: 'discovery' },
    ]);
    // A link watch's own lookup asks no store while its page is not gone.
    expect(asked).toEqual([]);
    expect(checkRow(tmp.db, listingId)?.nextCheckAt).toBe(clock.iso());
  });
});

describe('a queued lookup runs once (PR 48: POST /watches and the watch-lookup job)', () => {
  it('the job and a second caller leave a lookup alone while the route is still running it', async () => {
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let calls = 0;
    discover = async () => {
      calls += 1;
      await gate;
      return [result(LINK, 'shop.example.ca')];
    };
    build();
    const posting = post('/watches', { input: 'Acme ZX100' });
    await vi.waitFor(() => {
      if (calls !== 1) throw new Error('discovery not reached yet');
    });
    // The job's slot comes while discovery is still answering the route.
    const job = service.runDueLookups(new AbortController().signal);
    const again = service.runLookup(1);
    release();
    const [r, jobResult, againResult] = await Promise.all([posting, job, again]);
    expect(r.status).toBe(201);
    expect(calls).toBe(1);
    expect(jobResult).toEqual({ attempted: 0, done: 0 });
    expect(againResult).toBe(false);
    expect((r.json.watch as WatchView).lookup).toMatchObject({
      state: 'done',
      attempts: 1,
      dueAt: null,
    });
  });

  it('a lookup whose run died is taken again once its lease ends', async () => {
    const created = service.create(PROFILE, { input: 'Acme ZX100' });
    const leased = new Date(clock.ms + 60 * MIN).toISOString();
    // A run that claimed it and never finished (the process stopped): its lease is in the future.
    tmp.db.orm
      .update(schema.watch)
      .set({ lookupDueAt: leased })
      .where(eq(schema.watch.id, created.watch.id))
      .run();
    expect(await service.runDueLookups(new AbortController().signal)).toEqual({
      attempted: 0,
      done: 0,
    });
    clock.advance(60 * MIN);
    answer = [result(LINK, 'shop.example.ca')];
    expect(await service.runDueLookups(new AbortController().signal)).toEqual({
      attempted: 1,
      done: 1,
    });
  });
});
