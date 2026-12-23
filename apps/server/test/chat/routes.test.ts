// P2-8b2b: the chat's confirmation door. Each case the unit's rules R1 to R10 name: the routes on
// the real store, the real watch service and a real SQLite file, first through the assembled app
// (session, CSRF), then as a sub-app with the profile in a test header, as the search routes' tests
// have it. R6's cases on the store alone are store.test.ts; what an apply writes is apply.test.ts.
import { Worker } from 'node:worker_threads';
import { RunStoreBusyError } from '@agentic-dasher/agent';
import { openDatabase, schema } from '@agentic-dasher/db';
import { ChatProposalAnswer, ChatProposalCard, type Money } from '@agentic-dasher/shared';
import { eq } from 'drizzle-orm';
import type { Context } from 'hono';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../../src/app.ts';
import { type AppEnv, createAuthService, sessionOf } from '../../src/auth/index.ts';
import {
  APPLY_MS,
  createChatRoutes,
  FINISH_GIVE_UP_MS,
  FINISH_PAUSE_MS,
} from '../../src/chat/routes.ts';
import {
  APPLYING_MS,
  type ChatStore,
  createChatStore,
  PROPOSAL_TTL_MS,
} from '../../src/chat/store.ts';
import {
  CANNOT_CONFIRM_WORDS,
  cannotConfirmWords,
  MAYBE_MADE,
  REFUSED_WORDS,
  refusedWords,
} from '../../src/chat/words.ts';
import { createChannelService, createNotifyRoutes } from '../../src/notify/index.ts';
import { createSearchRoutes } from '../../src/search/routes.ts';
import { createSecretBox } from '../../src/secrets/index.ts';
import { createSettingsService } from '../../src/settings/index.ts';
import { createWatchRoutes, WatchError, type WatchServiceDeps } from '../../src/watches/index.ts';
import { CHEAP, call, PASSWORD, TEST_KEY, tokenOf } from '../auth/harness.ts';
import type { ConfirmRace, ConfirmRaced } from './confirm-racer.ts';
import { A, B, Chat, urlOf } from './harness.ts';

const NEVER = 987_654;
const HOUR = 3_600_000;
const CAD = (amountMinor: number) => ({ amountMinor, currency: 'CAD' as const });

let chat: Chat;
let store: ChatStore;
let talk: number;
let app: ReturnType<typeof createChatRoutes>;
let errors: string[];

function start(deps: Partial<WatchServiceDeps> = {}): void {
  chat?.dispose();
  chat = new Chat(deps);
  store = createChatStore({ db: chat.db, now: chat.world.clock.now });
  talk = store.createConversation(A);
  errors = [];
  app = createChatRoutes({
    db: chat.db,
    chat: store,
    watches: chat.watches,
    timers: chat.world.timers,
    monotonic: chat.world.clock.now,
    profileId: (c) => Number(c.req.header('x-profile') ?? A),
    onError: (error) => errors.push(String(error)),
  });
}
beforeEach(() => start());
afterEach(() => {
  vi.unstubAllGlobals();
  chat.dispose();
});

const later = (ms: number) => {
  chat.world.clock.ms += ms;
};
const proposals = (profileId = A, conversationId = talk) =>
  store.proposalsFor({ profileId, conversationId, runId: null });
const creating = (listingId: number, targetPrice: 'ask' | null = null) =>
  proposals().add({ kind: 'create_watch', profileId: A, listingId, targetPrice });

const said = async (res: Response) => {
  const text = await res.text();
  return { status: res.status, text, json: JSON.parse(text) };
};
const post = async (path: string, body: unknown = {}, profile = A) =>
  said(
    await app.request(`/chat/proposals/${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-profile': String(profile) },
      body: typeof body === 'string' ? body : JSON.stringify(body),
    }),
  );
const get = async (id: number | string, profile = A) =>
  said(await app.request(`/chat/proposals/${id}`, { headers: { 'x-profile': String(profile) } }));
/** An answer of confirm or dismiss, checked against the shared schema. */
async function decided(verb: 'confirm' | 'dismiss', id: number, body: object = {}) {
  const { status, json } = await post(`${id}/${verb}`, body);
  expect(status, JSON.stringify(json)).toBe(200);
  return ChatProposalAnswer.parse(json);
}
/** `targetPrice`: what the person answers where a target price is asked for. */
const confirm = (id: number, targetPrice?: Money | null) =>
  decided('confirm', id, targetPrice === undefined ? {} : { targetPrice });
async function card(id: number) {
  const { status, json } = await get(id);
  expect(status, JSON.stringify(json)).toBe(200);
  return ChatProposalCard.parse(json);
}
const BEING_DONE = 'This is being done now.';
const UNKNOWN = {
  result: 'outcome_unknown',
  message: MAYBE_MADE,
  applied: null,
  refusalCode: null,
};

/** A listing a search found, and a watch on it made as the UI makes one. */
async function watched(url = urlOf('shop')): Promise<{ id: number; listing: number }> {
  const listing = await chat.found({}, { url });
  const { id } = chat.watches.create(A, { input: url }).watch;
  await chat.watches.runLookup(id);
  return { id, listing };
}
/** What `update_watch` itself proposes, kept by the real store. */
async function updating(
  watch_id: number,
  patch: Record<string, unknown> = { status: 'pause' },
): Promise<number> {
  const { json } = await chat.call(
    'update_watch',
    { watch_id, status: 'keep', target_price: 'keep', ...patch },
    { services: { proposals: proposals() } },
  );
  expect(json.status).toBe('awaiting_confirmation');
  return json.proposal_id;
}
const targeting = (id: number) => updating(id, { target_price: 'ask' });
const watchTables = () =>
  JSON.stringify([
    chat.watchRows(),
    chat.db.orm.select().from(schema.watchListing).all(),
    chat.db.orm.select().from(schema.listingCheck).all(),
  ]);
/**
 * What a pending card says of confirming, against what confirming then answers: the code it would be
 * refused with, nothing to store, and a sentence that does not ask for a confirmation.
 */
async function refusedAsShown(id: number, code: string, answer?: Money | null) {
  const shown = await card(id);
  expect(shown, code).toMatchObject({
    state: 'pending',
    wouldRefuse: code,
    stale: code === 'watch_changed',
    refusalCode: null,
    message: cannotConfirmWords(code),
    change: { wouldStore: null, asks: null },
  });
  expect(shown.message).not.toMatch(/confirm this or/);
  const before = watchTables();
  expect(await confirm(id, answer)).toMatchObject({
    result: 'refused',
    refusalCode: code,
    applied: null,
  });
  expect(watchTables()).toBe(before);
  return shown;
}
/** Counts what is asked of the watch service's writers from here on. */
function writes() {
  const spies = (['create', 'update', 'runLookup'] as const).map((f) => vi.spyOn(chat.watches, f));
  return () => spies.reduce((n, s) => n + s.mock.calls.length, 0);
}
const setListing = (id: number, set: Partial<typeof schema.listing.$inferInsert>) =>
  chat.db.orm.update(schema.listing).set(set).where(eq(schema.listing.id, id)).run();
const twoVariants = (listing: number) =>
  setListing(listing, {
    variantsSeen: {
      observedAt: '2026-12-08T10:00:00.000Z',
      chosen: 'sku:A',
      seen: [
        { key: 'sku:A', label: 'Blue', selector: { sku: 'A' } },
        { key: 'sku:B', label: 'Red', selector: { sku: 'B' } },
      ],
    },
  });
/** The person switches the watch to the other variant, whose price was read in CAD. */
function switched(watch: number, listing: number): number {
  const next = chat.watches.switchVariant(A, watch, listing, 'sku:B').listingId;
  setListing(next, { currency: 'CAD' });
  return next;
}
const busy = () => {
  throw new RunStoreBusyError('locked');
};
/** Runs `fn` while another connection holds the write lock. */
async function locked<T>(fn: () => Promise<T>): Promise<T> {
  const other = openDatabase(chat.world.tmp.file);
  other.exec('BEGIN IMMEDIATE');
  try {
    return await fn();
  } finally {
    other.close();
  }
}

describe('in the assembled app', () => {
  function assembled() {
    const { db, watches, search } = chat;
    const now = chat.world.clock.now;
    const secrets = createSecretBox(TEST_KEY);
    const profileId = (c: Context) => sessionOf(c as Context<AppEnv>).profileId;
    const channels = createChannelService({ db, secrets, now });
    return createApp({
      version: '1',
      startedAt: now(),
      migrationLevel: 15,
      now,
      dbOk: () => true,
      rssBytes: () => 1,
      auth: createAuthService({ db, now, argon2: CHEAP }),
      settings: createSettingsService({ db, secrets, env: {} }),
      routes: {
        notify: createNotifyRoutes({ channels, profileId }),
        watches: createWatchRoutes({
          db,
          watches,
          refresh: () => ({ runId: 1, joined: false }),
          profileId,
        }),
        search: createSearchRoutes({ db, search, profileId }),
        chat: createChatRoutes({ db, chat: store, watches, profileId }),
      },
    });
  }

  it('needs a session and the CSRF headers; then a person confirms, dismisses and reads', async () => {
    const whole = assembled();
    const cookie = tokenOf(
      await call(whole, '/api/auth/setup', { body: { password: PASSWORD } }),
    ) as string;
    const [one, two] = [creating(await chat.found()), creating(1)];
    const at = (path: string) => `/api/chat/proposals/${path}`;
    const count = writes();
    expect((await call(whole, at(`${one}`))).status).toBe(401);
    for (const verb of ['confirm', 'dismiss']) {
      const path = at(`${one}/${verb}`);
      expect((await call(whole, path, { body: {} })).status).toBe(401);
      const wrong: Record<string, string>[] = [
        { Origin: 'https://evil.example' },
        { Origin: '' },
        { 'Content-Type': 'text/plain' },
      ];
      for (const headers of wrong) {
        const res = await call(whole, path, { body: {}, cookie, headers });
        expect(res.status, JSON.stringify(headers)).toBe(403);
      }
      // Neither is reached by a link.
      expect((await call(whole, path, { cookie })).status).toBe(404);
    }
    expect(count()).toBe(0);
    expect(store.proposal(A, one)?.state).toBe('pending');

    const res = await call(whole, at(`${one}/confirm`), { body: {}, cookie });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ result: 'applied', applied: { created: true } });
    expect(chat.watchRows()).toHaveLength(1);
    const no = await call(whole, at(`${two}/dismiss`), { body: {}, cookie });
    expect(await no.json()).toMatchObject({ result: 'dismissed' });
    const read = await call(whole, at(`${one}`), { cookie });
    expect(await read.json()).toMatchObject({ id: one, state: 'applied' });
  });
});

describe('who and what (R1)', () => {
  it('answers another profile’s proposal with the bytes of an id that never existed', async () => {
    const id = creating(await chat.found());
    const count = writes();
    for (const ask of [
      (i: number | string, p: number) => get(i, p),
      (i: number | string, p: number) => post(`${i}/confirm`, {}, p),
      (i: number | string, p: number) => post(`${i}/dismiss`, {}, p),
    ]) {
      const theirs = await ask(id, B);
      expect(theirs).toEqual(await ask(NEVER, A));
      expect(theirs).toMatchObject({ status: 404, json: { error: { code: 'not_found' } } });
      for (const bad of ['0', '-1', '1.5', 'x', '1e3', '99999999999999999999']) {
        expect(await ask(bad, A), bad).toEqual(theirs);
      }
    }
    expect(count()).toBe(0);
    expect(store.proposal(A, id)?.state).toBe('pending');
  });

  it('takes no body but {} where nothing is asked', async () => {
    const id = creating(await chat.found());
    const count = writes();
    for (const verb of ['confirm', 'dismiss']) {
      for (const body of [{ profileId: B }, { targetPrice: CAD(1) }, { id }, [], null, '', '{']) {
        const { status, json } = await post(`${id}/${verb}`, body);
        expect(status, JSON.stringify(body)).toBe(400);
        expect(json.error.code).toBe('invalid');
      }
    }
    expect(count()).toBe(0);
    expect(store.proposal(A, id)?.state).toBe('pending');
  });
});

describe('only a claimed proposal is applied (R2)', () => {
  it('2a: two confirmations at once: one applies, the other is told it is being applied', async () => {
    const id = creating(await chat.found(), 'ask');
    const create = vi.spyOn(chat.watches, 'create');
    const both = await Promise.all([confirm(id, CAD(90_000)), confirm(id, CAD(90_000))]);
    expect(both.map((r) => r.result).sort()).toEqual(['applied', 'applying']);
    expect(create).toHaveBeenCalledOnce();
    expect(chat.watchRows()).toHaveLength(1);
    expect(store.proposal(A, id)).toMatchObject({
      state: 'applied',
      outcome: { watchId: 1, created: true, targetPriceStored: true },
    });
  });

  it('2a, by two connections: each proposal is applied by one of them', async () => {
    const ids = [creating(await chat.found())];
    for (let i = 0; i < 12; i++) {
      ids.push(await updating(chat.watches.create(A, { input: `Widget ${i}` }).watch.id));
    }
    const gate = new SharedArrayBuffer(8);
    const flags = new Int32Array(gate);
    const { file } = chat.world.tmp;
    const now = chat.world.clock.ms;
    const sides = [0, 1].map(
      () =>
        new Promise<ConfirmRaced>((resolve, reject) => {
          const worker = new Worker(new URL('./confirm-racer.ts', import.meta.url), {
            execArgv: [],
            workerData: { file, now, gate, ids } satisfies ConfirmRace,
          });
          worker.once('message', resolve);
          worker.once('error', reject);
        }),
    );
    const failed = Promise.race(sides.map((s) => s.then(() => new Promise(() => {}))));
    while (Atomics.load(flags, 0) < 2) {
      await Promise.race([new Promise((resolve) => setTimeout(resolve, 2)), failed]);
    }
    Atomics.store(flags, 1, 1);
    Atomics.notify(flags, 1);
    const [one, two] = (await Promise.all(sides)) as [ConfirmRaced, ConfirmRaced];
    expect(one.writes + two.writes).toBe(ids.length);
    for (const i of ids.keys()) {
      const pair = [one.results[i], two.results[i]];
      expect(pair).toContain('applied');
      // The other side does not hold the claim, so it cannot say that it is being done.
      expect(['applied', 'outcome_unknown']).toEqual(expect.arrayContaining(pair));
    }
    expect(chat.watchRows()).toHaveLength(ids.length);
    expect(ids.map((id) => store.proposal(A, id)?.state)).toEqual(ids.map(() => 'applied'));
    expect(store.proposal(A, ids[0] as number)?.outcome).toMatchObject({ created: true });
  }, 20_000);

  it('claims and writes in one tick: nothing runs between the two', async () => {
    const id = creating(await chat.found());
    const order: string[] = [];
    const { claim } = store;
    vi.spyOn(store, 'claim').mockImplementation((...args) => {
      queueMicrotask(() => order.push('microtask'));
      order.push('claim');
      return claim(...args);
    });
    const { create } = chat.watches;
    vi.spyOn(chat.watches, 'create').mockImplementation((...args) => {
      order.push('write');
      return create(...args);
    });
    await confirm(id);
    expect(order).toEqual(['claim', 'write', 'microtask']);
  });

  it('2b: of one no longer pending, answers what it is; no write and no request', async () => {
    const { id: watch, listing } = await watched();
    const ids = {
      applied: await updating(watch, { status: 'pause' }),
      refused: await updating(watch, { status: 'pause' }),
      applying: creating(listing),
      dismissed: creating(listing),
      interrupted: 0,
      expired: 0,
    };
    await confirm(ids.applied);
    await confirm(ids.refused);
    await decided('dismiss', ids.dismissed);
    ids.interrupted = creating(listing);
    store.claim(A, ids.interrupted);
    later(APPLYING_MS + 1);
    store.claim(A, ids.applying);
    ids.expired = chat.db.orm
      .insert(schema.chatProposal)
      .values({
        profileId: A,
        conversationId: talk,
        proposal: {},
        state: 'pending',
        createdAt: chat.world.clock.iso,
        expiresAt: new Date(chat.world.clock.ms + 1).toISOString(),
      })
      .returning({ id: schema.chatProposal.id })
      .get().id;

    const fetched = vi.fn(() => Promise.reject(new Error('no network')));
    vi.stubGlobal('fetch', fetched);
    const count = writes();
    const before = watchTables();
    const requests = chat.world.requests.length;
    const answers: Record<string, unknown> = {};
    for (const [state, id] of Object.entries(ids)) {
      const first = await confirm(id);
      expect(first.result, state).toBe(state);
      expect(await confirm(id)).toEqual(first);
      expect(await decided('dismiss', id), state).toEqual(first);
      expect((await card(id)).state).toBe(state);
      answers[state] = first;
    }
    expect(answers).toMatchObject({
      applied: {
        applied: { watchId: watch, created: false, targetPriceStored: null },
        refusalCode: null,
        message: 'The watch was changed.',
      },
      refused: { applied: null, refusalCode: 'watch_changed' },
      interrupted: { applied: null, refusalCode: null, message: MAYBE_MADE },
    });
    expect(count()).toBe(0);
    expect(watchTables()).toBe(before);
    expect(chat.world.requests).toHaveLength(requests);
    expect(chat.discovered).toEqual([]);
    expect(fetched).not.toHaveBeenCalled();
  });

  it('2c: a millisecond past its expiry, answers expired and applies nothing', async () => {
    const listing = await chat.found();
    const [last, late] = [creating(listing), creating(listing)];
    later(PROPOSAL_TTL_MS);
    expect((await confirm(last)).result).toBe('applied');
    const count = writes();
    later(1);
    expect(await confirm(late)).toMatchObject({ result: 'expired', applied: null });
    expect(count()).toBe(0);
  });
});

describe('the apply is bounded (R3)', () => {
  const goneListing = async () => {
    const listing = await chat.found();
    setListing(listing, { goneAt: chat.world.clock.iso });
    return creating(listing, 'ask');
  };

  it('stops the new watch’s lookup 60 s after the claim: the watch is kept, its lookup due', async () => {
    let signal: AbortSignal | undefined;
    start({
      discover: (request) => {
        signal = request.signal;
        return new Promise((_, reject) => {
          signal?.addEventListener('abort', () => reject(new Error('stopped')));
        });
      },
    });
    const id = await goneListing();
    const answer = confirm(id, CAD(90_000));
    await chat.world.advance(APPLY_MS - 1);
    expect(signal?.aborted).toBe(false);
    expect(store.proposal(A, id)?.state).toBe('applying');
    await chat.world.advance(1);
    expect(signal?.aborted).toBe(true);
    expect(await answer).toMatchObject({
      result: 'applied',
      applied: { watchId: 1, created: true, targetPriceStored: true },
      message: 'The watch was added.',
    });
    expect(chat.watches.get(A, 1).watch).toMatchObject({
      status: 'active',
      rules: { targetPrice: CAD(90_000) },
      lookup: { state: 'queued', attempts: 1, error: 'discovery_failed' },
    });
    expect([APPLY_MS, FINISH_GIVE_UP_MS, FINISH_PAUSE_MS]).toEqual([60_000, 100_000, 1_000]);
  });

  it('leaves no timer behind, whether it applied or threw', async () => {
    const listing = await chat.found();
    const timers = chat.world.timers.size;
    await confirm(creating(listing));
    vi.spyOn(chat.watches, 'create').mockImplementation(() => {
      throw new Error('disk');
    });
    await confirm(creating(await chat.found({}, { url: urlOf('b') })));
    expect(chat.world.timers.size).toBe(timers);
  });
});

describe('finish is tried again, the apply never is (R4)', () => {
  it('4a: busy twice, then free: recorded, and the answer is the applied one', async () => {
    const { id: watch } = await watched();
    const id = await updating(watch);
    const other = openDatabase(chat.world.tmp.file);
    const { update } = chat.watches;
    const applies = vi.spyOn(chat.watches, 'update').mockImplementation((...args) => {
      const done = update(...args);
      other.exec('BEGIN IMMEDIATE');
      return done;
    });
    const claims = vi.spyOn(store, 'claim');
    const finishes = vi.spyOn(store, 'finish');
    try {
      const answer = confirm(id);
      await chat.world.advance(0);
      expect(finishes).toHaveBeenCalledTimes(1);
      await chat.world.advance(FINISH_PAUSE_MS);
      expect(finishes).toHaveBeenCalledTimes(2);
      other.exec('ROLLBACK');
      await chat.world.advance(FINISH_PAUSE_MS);
      expect(await answer).toMatchObject({
        result: 'applied',
        applied: { watchId: watch, created: false },
      });
    } finally {
      other.close();
    }
    expect([claims, applies, finishes].map((s) => s.mock.calls.length)).toEqual([1, 1, 3]);
    expect(store.proposal(A, id)).toMatchObject({ state: 'applied', outcome: { watchId: watch } });
  });

  it('4b: busy until the route gives up: the outcome is unknown, and is interrupted later', async () => {
    const { id: watch } = await watched();
    const id = await updating(watch);
    const applies = vi.spyOn(chat.watches, 'update');
    const claims = vi.spyOn(store, 'claim');
    const finishes = vi.spyOn(store, 'finish').mockImplementation(busy);
    let over = false;
    const answer = confirm(id).finally(() => {
      over = true;
    });
    await chat.world.advance(FINISH_GIVE_UP_MS - 1);
    expect(over).toBe(false);
    await chat.world.advance(1);
    expect(over).toBe(true);
    expect(await answer).toEqual({ id, ...UNKNOWN });
    expect([claims, applies].map((s) => s.mock.calls.length)).toEqual([1, 1]);
    expect(finishes.mock.calls.length).toBe(FINISH_GIVE_UP_MS / FINISH_PAUSE_MS + 1);
    expect(errors).toHaveLength(1);
    expect(store.proposal(A, id)?.state).toBe('applying');
    later(APPLYING_MS - FINISH_GIVE_UP_MS + 1);
    expect((await card(id)).state).toBe('interrupted');
    expect((await confirm(id)).message).toBe(MAYBE_MADE);
    expect(applies).toHaveBeenCalledOnce();
  });

  it('measures the give-up on a clock that a change of the time does not move', async () => {
    const { id: watch } = await watched();
    const id = await updating(watch);
    app = createChatRoutes({
      db: chat.db,
      chat: store,
      watches: chat.watches,
      timers: chat.world.timers,
    });
    vi.spyOn(store, 'finish').mockImplementationOnce(busy);
    let at = Date.now();
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => {
      at += HOUR;
      return at;
    });
    try {
      const answer = confirm(id);
      await chat.world.advance(FINISH_PAUSE_MS);
      expect((await answer).result).toBe('applied');
    } finally {
      clock.mockRestore();
    }
  });

  it('tells the log of a new watch’s lookup that failed; the watch is made', async () => {
    const id = creating(await chat.found());
    vi.spyOn(chat.watches, 'runLookup').mockRejectedValue(new Error('locked'));
    expect((await confirm(id)).applied).toMatchObject({ created: true });
    expect(errors).toEqual(['Error: locked']);
  });

  it('gives up at once on an error that is not a busy database', async () => {
    const { id: watch } = await watched();
    const id = await updating(watch);
    const finishes = vi.spyOn(store, 'finish').mockImplementation(() => {
      throw new Error('disk I/O error');
    });
    expect(await confirm(id)).toEqual({ id, ...UNKNOWN });
    expect(finishes).toHaveBeenCalledOnce();
    expect(errors).toEqual(['Error: disk I/O error']);
  });
});

describe('when the route cannot say what happened, it says so (R5)', () => {
  it('5a: an apply that throws after the write: unknown, then interrupted, never made again', async () => {
    const { id: watch } = await watched();
    const id = await updating(watch);
    const { update } = chat.watches;
    const applies = vi.spyOn(chat.watches, 'update').mockImplementation((...args) => {
      update(...args);
      throw new Error('after the write');
    });
    expect(await confirm(id)).toEqual({ id, ...UNKNOWN });
    expect(MAYBE_MADE).toBe('This may have been made. Check your watches.');
    expect(chat.watches.get(A, watch).watch.status).toBe('paused');
    expect(errors).toEqual(['Error: after the write']);
    // Nothing is making it any more, so nothing says that it is being done.
    expect(await confirm(id)).toEqual({ id, ...UNKNOWN });
    expect(await decided('dismiss', id)).toEqual({ id, ...UNKNOWN });
    expect(await card(id)).toMatchObject({ state: 'applying', message: MAYBE_MADE });
    later(APPLYING_MS + 1);
    expect(await confirm(id)).toMatchObject({ result: 'interrupted', message: MAYBE_MADE });
    expect(applies).toHaveBeenCalledOnce();
  });

  it('says so after a restart too, of a change the process that is gone was making', async () => {
    const { id: watch } = await watched();
    const id = await updating(watch);
    store.claim(A, id);
    expect(await confirm(id)).toMatchObject({ result: 'applying', message: BEING_DONE });
    expect((await card(id)).message).toBe(BEING_DONE);
    store = createChatStore({ db: chat.db, now: chat.world.clock.now });
    app = createChatRoutes({ db: chat.db, chat: store, watches: chat.watches });
    expect(await confirm(id)).toEqual({ id, ...UNKNOWN });
    expect(await card(id)).toMatchObject({ state: 'applying', message: MAYBE_MADE });
    expect(store.proposal(A, id)?.state).toBe('applying');
    expect(chat.watches.get(A, watch).watch.status).toBe('active');
  });

  it('L5: a watch that was written and cannot be read back is unknown, never refused', async () => {
    const id = creating(await chat.found());
    const { create, get } = chat.watches;
    vi.spyOn(chat.watches, 'create').mockImplementation((...args) => {
      const made = create(...args);
      vi.spyOn(chat.watches, 'get').mockImplementation(() => {
        throw new WatchError('not_found', 'no such watch');
      });
      return made;
    });
    expect(await confirm(id)).toEqual({ id, ...UNKNOWN });
    vi.spyOn(chat.watches, 'get').mockImplementation(get);
    expect(chat.watchRows()).toHaveLength(1);
    expect(store.proposal(A, id)?.state).toBe('applying');
  });

  it('5b: a refusal is recorded with its code, and nothing is written', async () => {
    const { id: watch, listing } = await watched();
    const paused = await updating(watch);
    const priced = await targeting(watch);
    const elsewhere = await chat.found({}, { url: urlOf('b') });
    const variant = creating(elsewhere);
    chat.watches.update(A, watch, { dropBasisPoints: 900 });
    setListing(elsewhere, { urlCanonical: `${urlOf('b')}#variant=v2` });
    const refused = async (id: number, code: string, given?: null) => {
      const before = watchTables();
      const answer = await confirm(id, given);
      expect(answer).toEqual({
        id,
        result: 'refused',
        message: refusedWords(code),
        applied: null,
        refusalCode: code,
      });
      expect(watchTables()).toBe(before);
      expect(store.proposal(A, id)).toMatchObject({
        state: 'refused',
        outcome: { refusalCode: code },
      });
    };
    await refused(paused, 'watch_changed');
    await refused(variant, 'listing_not_watchable');
    chat.watches.update(A, watch, { dropBasisPoints: 500 });
    setListing(listing, { currency: 'unknown' });
    await refused(priced, 'no_currency_yet', null);
    await refused(creating(NEVER), 'not_found');
    chat.watches.archive(A, watch);
    await refused(await updatingRaw(watch), 'archived');
    expect(errors).toEqual([]);
  });
  const updatingRaw = async (watchId: number) =>
    proposals().add({
      kind: 'update_watch',
      profileId: A,
      watchId,
      paused: true,
      targetPrice: { change: 'keep' },
      before: { paused: false, targetPrice: null, dropBasisPoints: 500, restock: false },
    });

  it('an apply that outlasts the 2 minutes: finish says interrupted or not_found, the answer unknown', async () => {
    for (const gone of [false, true]) {
      const { id: watch } = await watched();
      chat.watches.update(A, watch, { paused: false });
      const id = await updating(watch);
      const { update } = chat.watches;
      const spy = vi.spyOn(chat.watches, 'update').mockImplementation((...args) => {
        const done = update(...args);
        later(APPLYING_MS + 1);
        if (gone) expect(store.deleteConversation(A, talk)).toBe('deleted');
        else expect(store.proposal(A, id)?.state).toBe('interrupted');
        return done;
      });
      expect(await confirm(id), String(gone)).toEqual({ id, ...UNKNOWN });
      spy.mockRestore();
    }
  });
});

describe('a claim this process holds (R6)', () => {
  it('is not lost to a screen that reads while it is applied, the clock set back', async () => {
    const { id: watch } = await watched();
    const id = await updating(watch);
    later(-HOUR);
    const { update } = chat.watches;
    vi.spyOn(chat.watches, 'update').mockImplementation((...args) => {
      expect(store.proposal(A, id)?.state).toBe('applying');
      expect(store.deleteConversation(A, talk)).toBe('applying');
      return update(...args);
    });
    expect((await confirm(id)).result).toBe('applied');
    expect(store.deleteConversation(A, talk)).toBe('deleted');
  });

  it('is let go when the route gives up, so its row is not stuck', async () => {
    const { id: watch } = await watched();
    const [thrown, unfinished] = [await updating(watch), await updating(watch)];
    later(-HOUR);
    const spy = vi.spyOn(chat.watches, 'update').mockImplementation(() => {
      throw new Error('disk');
    });
    expect((await confirm(thrown)).result).toBe('outcome_unknown');
    expect(store.proposal(A, thrown)?.state).toBe('interrupted');
    spy.mockRestore();
    const finish = vi.spyOn(store, 'finish').mockImplementation(busy);
    const answer = confirm(unfinished);
    await chat.world.advance(FINISH_GIVE_UP_MS);
    expect((await answer).result).toBe('outcome_unknown');
    finish.mockRestore();
    expect(store.proposal(A, unfinished)?.state).toBe('interrupted');
  });

  it('stays held when another confirmation of it is answered', async () => {
    const { id: watch } = await watched();
    const id = await updating(watch);
    later(-HOUR);
    vi.spyOn(store, 'finish').mockImplementationOnce(busy);
    const first = confirm(id);
    await chat.world.advance(0);
    expect((await confirm(id)).result).toBe('applying');
    expect((await card(id)).state).toBe('applying');
    await chat.world.advance(FINISH_PAUSE_MS);
    expect((await first).result).toBe('applied');
  });
});

describe('the card (R7)', () => {
  it('of a new watch: the listing as stored now, what would be stored, and who follows it', async () => {
    const title = 'Widget <b>Pro</b> & "co"';
    const listing = await chat.found();
    setListing(listing, { title });
    twoVariants(listing);
    const [priced, plain] = [creating(listing, 'ask'), creating(listing)];
    const shown = {
      listingId: listing,
      host: 'shop.example.ca',
      title,
      currency: 'CAD',
      gone: false,
    };
    expect(await card(priced)).toEqual({
      id: priced,
      state: 'pending',
      message: 'Nothing has changed yet: confirm this or dismiss it.',
      applied: null,
      refusalCode: null,
      createdAt: chat.world.clock.iso,
      expiresAt: new Date(chat.world.clock.ms + PROPOSAL_TTL_MS).toISOString(),
      decidedAt: null,
      stale: false,
      wouldRefuse: null,
      change: {
        kind: 'create_watch',
        targetPrice: 'ask',
        // With none given: the default rule the service would store.
        wouldStore: { paused: false, targetPrice: null, dropBasisPoints: 500, restock: false },
        // With one: no drop alert beside it.
        asks: { currency: 'CAD', holds: { paused: false, dropBasisPoints: null, restock: false } },
        listing: { ...shown, variant: 'Blue' },
        watchThere: null,
        followedBy: [],
      },
    });
    expect((await card(plain)).change).toMatchObject({
      targetPrice: 'none',
      wouldStore: { targetPrice: null, dropBasisPoints: 500 },
      asks: null,
    });
    const { applied } = await confirm(priced, CAD(90_000));
    const watchId = applied?.watchId as number;
    expect((await card(plain)).change).toMatchObject({ followedBy: [watchId] });
    // A watch that no longer follows it is not named so, but it is still the one at the address.
    chat.watches.setListingRole(A, watchId, listing, 'exclude');
    expect((await card(plain)).change).toMatchObject({
      followedBy: [],
      watchThere: { watchId, status: 'active', tracksListing: false },
      wouldStore: null,
    });
  });

  /** What the card says a create would store, against what the watch confirming answers holds. */
  async function asShown(id: number, given?: Money) {
    const { change } = await card(id);
    if (change?.kind !== 'create_watch') throw new Error('not a create');
    const answer = await confirm(id, given);
    const { watch } = chat.watches.get(A, answer.applied?.watchId as number);
    const said = given ? { ...change.asks?.holds, targetPrice: given } : change.wouldStore;
    expect(said).toEqual({ ...watch.rules, paused: watch.status === 'paused' });
    return { change, answer };
  }

  it('says that a watch already at the address stays as it is, and asks for no target', async () => {
    const listing = await chat.found();
    const id = creating(listing, 'ask');
    const { id: watch } = await watched();
    chat.watches.update(A, watch, { targetPrice: CAD(65_000), restock: true, paused: true });
    const { change, answer } = await asShown(id);
    expect(change).toMatchObject({
      targetPrice: 'ask',
      asks: null,
      wouldStore: { targetPrice: CAD(65_000), paused: true },
      watchThere: { watchId: watch, status: 'paused', tracksListing: true },
    });
    expect(answer.applied).toEqual({
      watchId: watch,
      created: false,
      targetPriceStored: null,
      target: { price: CAD(65_000) },
    });
  });

  it('says that a name’s watch which tracks the listing leaves a second one to be made', async () => {
    const listing = await chat.found();
    const name = chat.watches.create(A, { input: 'Widget Pro' }).watch.id;
    chat.db.orm
      .insert(schema.watchListing)
      .values({ profileId: A, watchId: name, listingId: listing, role: 'tracked', addedBy: 'user' })
      .run();
    const { change, answer } = await asShown(creating(listing, 'ask'), CAD(80_000));
    expect(change).toMatchObject({
      asks: { currency: 'CAD' },
      watchThere: null,
      followedBy: [name],
    });
    expect(answer.applied).toMatchObject({ created: true, targetPriceStored: true });
    expect(answer.applied?.watchId).not.toBe(name);
  });

  it('says that nothing would be stored where confirming is refused for the listing or its watch', async () => {
    const pending = creating(await chat.found());
    const watchId = chat.watches.create(A, { input: urlOf('shop') }).watch.id;
    const moved = await chat.found({}, { url: urlOf('b') });
    setListing(moved, { urlCanonical: `${urlOf('b')}#variant=v2` });
    for (const [id, watchThere, code] of [
      [pending, { watchId, status: 'active', tracksListing: false }, 'watch_lookup_pending'],
      [creating(moved), null, 'listing_not_watchable'],
      [creating(NEVER), null, 'not_found'],
    ] as const) {
      expect((await card(id)).change, code).toMatchObject({ wouldStore: null, watchThere });
      expect((await confirm(id)).refusalCode).toBe(code);
    }
    // A read that failed is not such a refusal.
    const listed = creating(await chat.found({}, { url: urlOf('c') }));
    const list = vi.spyOn(chat.watches, 'list');
    await card(listed);
    // Every watch is listed once a card.
    expect(list).toHaveBeenCalledOnce();
    list.mockImplementation(() => {
      throw new Error('disk');
    });
    expect((await app.request(`/chat/proposals/${listed}`)).status).toBe(500);
    list.mockRestore();
    vi.spyOn(chat.watches, 'market').mockImplementation(() => {
      throw new Error('disk');
    });
    expect((await app.request(`/chat/proposals/${listed}`)).status).toBe(500);
  });

  it('of a create shows the code confirming would give: another currency, none, no market', async () => {
    const listing = await chat.found();
    const [usd, unknown, unset, plain] = [
      creating(listing, 'ask'),
      creating(listing, 'ask'),
      creating(listing, 'ask'),
      creating(listing),
    ];
    // Its last search price is in CAD: which of the two the person would type in cannot be said.
    setListing(listing, { currency: 'USD' });
    expect((await refusedAsShown(usd, 'currency_mismatch', null)).change).toMatchObject({
      targetPrice: 'ask',
      listing: { currency: 'USD' },
    });
    setListing(listing, { currency: 'unknown' });
    await refusedAsShown(unknown, 'no_currency_yet', null);
    // With no target there is no currency to agree on.
    expect(await card(plain)).toMatchObject({
      wouldRefuse: null,
      change: { wouldStore: { targetPrice: null } },
    });
    setListing(listing, { currency: 'CAD' });
    chat.market = null;
    await refusedAsShown(unset, 'market_not_set', CAD(80_000));
    await refusedAsShown(plain, 'market_not_set');
  });

  it('of a create at an address already watched needs no market and no currency, nor does confirming', async () => {
    const listing = await chat.found();
    const [same, usd] = [creating(listing, 'ask'), creating(listing, 'ask')];
    const { id: watch } = await watched();
    chat.market = null;
    expect(await card(same)).toMatchObject({
      wouldRefuse: null,
      change: { watchThere: { watchId: watch }, wouldStore: { dropBasisPoints: 500 } },
    });
    expect((await confirm(same)).applied).toMatchObject({ watchId: watch, created: false });
    setListing(listing, { currency: 'USD' });
    expect(await card(usd)).toMatchObject({ wouldRefuse: null, change: { asks: null } });
    expect((await confirm(usd)).applied).toMatchObject({ watchId: watch, created: false });
  });

  it('of an update shows the code confirming would give, and still what was suggested', async () => {
    const { id: watch, listing } = await watched();
    const [unknown, changed, gone, resume] = [
      await targeting(watch),
      await targeting(watch),
      await targeting(watch),
      await updating(watch, { status: 'pause', target_price: 'clear' }),
    ];
    setListing(listing, { currency: 'unknown' });
    await refusedAsShown(unknown, 'no_currency_yet', null);
    setListing(listing, { currency: 'CAD' });
    chat.watches.update(A, watch, { restock: true });
    expect((await refusedAsShown(changed, 'watch_changed', null)).change).toMatchObject({
      suggested: { paused: null, targetPrice: 'ask' },
    });
    chat.watches.archive(A, watch);
    expect((await refusedAsShown(gone, 'archived', CAD(80_000))).change).toMatchObject({
      suggested: { paused: null, targetPrice: 'ask' },
      now: { status: 'archived' },
    });
    expect((await refusedAsShown(resume, 'archived')).change).toMatchObject({
      suggested: { paused: true, targetPrice: 'clear' },
    });
    const never = proposals().add({
      kind: 'update_watch',
      profileId: A,
      watchId: NEVER,
      paused: false,
      targetPrice: { change: 'keep' },
      before: { paused: true, targetPrice: null, dropBasisPoints: 500, restock: false },
    });
    expect((await refusedAsShown(never, 'not_found')).change).toMatchObject({ now: null });
  });

  it('of an update checks the rules as the service does, and only when it touches them', async () => {
    const { id: watch } = await watched();
    const rules = { paused: false, targetPrice: null, dropBasisPoints: 500, restock: false };
    const base = { kind: 'update_watch', profileId: A, watchId: watch, before: rules } as const;
    // A cooldown the service would not take today, as an older row could hold.
    chat.db.orm.update(schema.watch).set({ cooldownS: 60 }).run();
    const clear = proposals().add({ ...base, paused: null, targetPrice: { change: 'clear' } });
    await refusedAsShown(clear, 'cooldown_too_short');
    // Asked for a target, the card says one thing whichever the person chooses.
    for (const answer of [CAD(80_000), null]) {
      const ask = proposals().add({ ...base, paused: true, targetPrice: { change: 'ask' } });
      await refusedAsShown(ask, 'cooldown_too_short', answer);
    }
    const pause = proposals().add({ ...base, paused: true, targetPrice: { change: 'keep' } });
    expect(await card(pause)).toMatchObject({ wouldRefuse: null, change: { wouldStore: {} } });
    expect((await confirm(pause)).result).toBe('applied');
  });

  it('says which listings are gone, which still count as followed', async () => {
    const { id: watch, listing } = await watched();
    const [made, update] = [creating(listing), await targeting(watch)];
    const at = async (id: number) => {
      const { change, wouldRefuse } = await card(id);
      const listings = change?.kind === 'update_watch' ? change.now?.listings : [change?.listing];
      return [wouldRefuse, listings?.map((l) => l?.gone)];
    };
    expect([await at(made), await at(update)]).toEqual([
      [null, [false]],
      [null, [false]],
    ]);
    setListing(listing, { goneAt: chat.world.clock.iso });
    expect([await at(made), await at(update)]).toEqual([
      [null, [true]],
      [null, [true]],
    ]);
    expect((await confirm(update, CAD(80_000))).result).toBe('applied');
  });

  it('of one no longer pending says nothing of a confirmation, which would store nothing', async () => {
    const { id: watch, listing } = await watched();
    const [done, no, made] = [await targeting(watch), await updating(watch), creating(listing)];
    await confirm(done, CAD(80_000));
    await decided('dismiss', no);
    await confirm(made);
    const { message } = await card(made);
    // Confirming any of them would be refused now, were it still pending.
    chat.market = null;
    setListing(listing, { urlCanonical: `${urlOf('shop')}#variant=v2` });
    expect((await card(made)).message).toBe(message);
    for (const id of [done, no, made]) {
      const shown = await card(id);
      expect(shown).toMatchObject({
        stale: false,
        wouldRefuse: null,
        change: { wouldStore: null, asks: null },
      });
    }
    expect((await card(done)).change).toMatchObject({
      suggested: { paused: null, targetPrice: 'ask' },
      now: { targetPrice: CAD(80_000) },
    });
  });

  it('names a variant by its pin, and no variant or title where none was read', async () => {
    const listing = await chat.found();
    const id = creating(listing);
    expect((await card(id)).change).toMatchObject({ listing: { variant: null } });
    const pin = { by: 'default', key: 'sku:B', selector: { sku: 'B' }, label: 'Red as pinned' };
    setListing(listing, { variantPin: pin as never });
    expect((await card(id)).change).toMatchObject({ listing: { variant: 'Red as pinned' } });
    twoVariants(listing);
    expect((await card(id)).change).toMatchObject({ listing: { variant: 'Red' } });
    setListing(listing, { title: urlOf('shop') });
    expect((await card(id)).change).toMatchObject({ listing: { title: null } });
    // One that is no listing of this person's any more is said as none.
    expect((await card(creating(NEVER))).change).toMatchObject({ listing: null, followedBy: [] });
  });

  it('of an update: the watch as it is now beside what the proposal held', async () => {
    const { id: watch, listing } = await watched();
    twoVariants(listing);
    const id = await targeting(watch);
    const held = { paused: false, targetPrice: null, dropBasisPoints: 500, restock: false };
    const change = {
      kind: 'update_watch',
      watchId: watch,
      suggested: { paused: null, targetPrice: 'ask' },
      wouldStore: held,
      asks: { currency: 'CAD', holds: { paused: false, dropBasisPoints: 500, restock: false } },
      before: held,
      now: {
        ...held,
        status: 'active',
        name: null,
        listings: [
          {
            listingId: listing,
            host: 'shop.example.ca',
            title: 'Widget Pro',
            variant: 'Blue',
            currency: 'CAD',
            gone: false,
          },
        ],
      },
    };
    const first = await card(id);
    expect(first).toMatchObject({ stale: false, wouldRefuse: null, applied: null });
    expect(first.change).toEqual(change);
    chat.watches.update(A, watch, { paused: true, targetPrice: CAD(65_000) });
    const second = await card(id);
    expect(second).toMatchObject({ stale: true, wouldRefuse: 'watch_changed' });
    expect(second.change).toEqual({
      ...change,
      wouldStore: null,
      asks: null,
      now: { ...change.now, status: 'paused', paused: true, targetPrice: CAD(65_000) },
    });
    expect((await card(await updating(watch, { status: 'pause' }))).change).toMatchObject({
      wouldStore: { paused: true, targetPrice: CAD(65_000) },
    });
    // A clear and a resume, and a cleared last rule becomes the default one.
    chat.watches.update(A, watch, { dropBasisPoints: null });
    const cleared = await updating(watch, { status: 'resume', target_price: 'clear' });
    expect((await card(cleared)).change).toMatchObject({
      wouldStore: { paused: false, targetPrice: null, dropBasisPoints: 500 },
      before: { paused: true, targetPrice: CAD(65_000), dropBasisPoints: null },
    });
  });

  it('names a watch on a name by it, a title no read gave as none, and only what is followed', async () => {
    const watch = chat.watches.create(A, { input: 'Widget Pro' }).watch.id;
    const [one, two] = [await chat.found(), await chat.found({}, { url: urlOf('b') })];
    setListing(one, { title: urlOf('shop') });
    for (const [listingId, role] of [
      [one, 'tracked'],
      [two, 'candidate'],
    ] as const) {
      chat.db.orm
        .insert(schema.watchListing)
        .values({ profileId: A, watchId: watch, listingId, role, addedBy: 'user' })
        .run();
    }
    const { change } = await card(await updating(watch));
    expect(change).toMatchObject({
      now: { name: 'Widget Pro', listings: [{ listingId: one, title: null, variant: null }] },
    });
    expect(change?.kind === 'update_watch' && change.now?.listings).toHaveLength(1);
  });

  it('is not stale once decided, nor for a deleted watch, which it shows as deleted', async () => {
    const { id: watch } = await watched();
    const [done, left] = [await updating(watch), await targeting(watch)];
    await confirm(done);
    expect(await card(done)).toMatchObject({ state: 'applied', stale: false });
    chat.watches.update(A, watch, { dropBasisPoints: 900 });
    chat.watches.archive(A, watch);
    expect(await card(left)).toMatchObject({
      stale: false,
      change: { now: { status: 'archived' } },
    });
    expect((await confirm(left, null)).refusalCode).toBe('archived');
    const never = proposals().add({
      kind: 'update_watch',
      profileId: A,
      watchId: NEVER,
      paused: true,
      targetPrice: { change: 'keep' },
      before: { paused: false, targetPrice: null, dropBasisPoints: 500, restock: false },
    });
    expect(await card(never)).toMatchObject({ stale: false, change: { now: null } });
    // A read that failed is not a watch that is not there.
    vi.spyOn(chat.watches, 'get').mockImplementation(() => {
      throw new Error('disk');
    });
    expect((await app.request(`/chat/proposals/${never}`)).status).toBe(500);
  });

  it('7a: the second of two for one watch is stale once the first is confirmed', async () => {
    const { id: watch } = await watched();
    const [first, second] = [await updating(watch), await targeting(watch)];
    expect((await card(second)).stale).toBe(false);
    expect((await confirm(first)).result).toBe('applied');
    expect(await card(second)).toMatchObject({ state: 'pending', stale: true });
    const before = watchTables();
    expect(await confirm(second, CAD(80_000))).toMatchObject({
      result: 'refused',
      refusalCode: 'watch_changed',
    });
    expect(watchTables()).toBe(before);
  });

  it('7b: one whose stored JSON is no proposal reads expired, with no change to show', async () => {
    const id = chat.db.orm
      .insert(schema.chatProposal)
      .values({
        profileId: A,
        conversationId: talk,
        proposal: { kind: 'create_watch' },
        state: 'pending',
        createdAt: chat.world.clock.iso,
        expiresAt: new Date(chat.world.clock.ms + PROPOSAL_TTL_MS).toISOString(),
      })
      .returning({ id: schema.chatProposal.id })
      .get().id;
    expect(await card(id)).toMatchObject({ state: 'expired', change: null, stale: false });
    expect((await confirm(id)).result).toBe('expired');
  });

  it('7c: a busy database is a 503, never a guessed state, and safe to ask again', async () => {
    const listing = await chat.found();
    const [old, fresh] = [creating(listing), creating(listing)];
    later(PROPOSAL_TTL_MS + 1);
    const BUSY = { error: { code: 'busy', message: 'The database is busy; try again.' } };
    await locked(async () => {
      for (const answer of [
        await get(old),
        await post(`${old}/confirm`),
        await post(`${fresh}/dismiss`),
      ]) {
        expect(answer).toMatchObject({ status: 503, json: BUSY });
      }
    });
    expect(chat.db.orm.select().from(schema.chatProposal).all()).toMatchObject([
      { state: 'pending' },
      { state: 'pending' },
    ]);
    expect((await card(old)).state).toBe('expired');
    // Another failure is not said to be a busy database.
    vi.spyOn(store, 'proposal').mockImplementation(() => {
      throw new Error('disk');
    });
    expect((await app.request(`/chat/proposals/${old}`)).status).toBe(500);
  });
});

describe('which listings the watch followed (R8)', () => {
  it('8a: a watch switched to another variant since is changed: refused, nothing written', async () => {
    const { id: watch, listing } = await watched();
    twoVariants(listing);
    const id = await targeting(watch);
    expect(store.proposal(A, id)?.proposal).toMatchObject({ before: { listingIds: [listing] } });
    const next = switched(watch, listing);
    expect(await card(id)).toMatchObject({
      stale: true,
      change: { now: { listings: [{ listingId: next, variant: 'Red' }] } },
    });
    const before = watchTables();
    // The question was about the other variant: not even the present target is confirmed as kept.
    expect(await confirm(id, null)).toMatchObject({
      result: 'refused',
      refusalCode: 'watch_changed',
    });
    expect(watchTables()).toBe(before);
    // One proposed since then holds.
    expect((await confirm(await targeting(watch), CAD(80_000))).result).toBe('applied');
  });

  it('8b: one stored before this was recorded confirms as it did', async () => {
    const { id: watch, listing } = await watched();
    twoVariants(listing);
    const id = await targeting(watch);
    const made = store.proposal(A, id)?.proposal;
    if (made?.kind !== 'update_watch') throw new Error('not an update');
    const { listingIds, ...before } = made.before;
    expect(listingIds).toEqual([listing]);
    const old = proposals().add({
      kind: 'update_watch',
      profileId: A,
      watchId: watch,
      paused: null,
      targetPrice: { change: 'ask' },
      before,
    });
    switched(watch, listing);
    expect((await card(old)).stale).toBe(false);
    expect((await confirm(old, CAD(80_000))).result).toBe('applied');
  });

  /** A watch on a name, whose lookup finds one page per title given, in that order of runs. */
  function named(...titles: string[]) {
    const runs = [...titles];
    start({
      discover: async () => [
        {
          url: urlOf('shop'),
          storeHost: 'shop.example.ca',
          marketPrefix: '',
          title: runs.shift() ?? 'Widget Pro',
          gtin: null,
          mpn: null,
          sku: null,
          brand: null,
          variant: {},
        },
      ],
    });
    const { id } = chat.watches.create(A, { input: 'Widget Pro' }).watch;
    const lookup = async () => {
      chat.db.orm
        .update(schema.watch)
        .set({ lookupState: 'queued', lookupDueAt: chat.world.clock.iso })
        .run();
      await chat.watches.runLookup(id);
      const [found] = chat.watches.get(A, id).listings;
      if (found === undefined) throw new Error('the lookup linked nothing');
      setListing(found.listingId, { currency: 'CAD' });
      return found;
    };
    return { id, lookup };
  }
  const follow = (watchId: number, listingId: number) =>
    chat.db.orm
      .insert(schema.watchListing)
      .values({ profileId: A, watchId, listingId, role: 'tracked', addedBy: 'discovery' })
      .run();

  it('a pause proposed before a name’s lookup applies once the lookup has linked a listing', async () => {
    const { id: watch, lookup } = named();
    const id = await updating(watch);
    expect((await lookup()).role).toBe('tracked');
    expect((await card(id)).stale).toBe(false);
    expect(await confirm(id)).toMatchObject({
      result: 'applied',
      message: 'The watch was changed.',
    });
  });

  it('a pause or a clear is not compared on the listings, whatever became of them', async () => {
    const { id: watch, listing } = await watched();
    twoVariants(listing);
    const ids = [
      await updating(watch, { target_price: 'clear' }),
      await updating(watch, { status: 'pause' }),
    ];
    switched(watch, listing);
    for (const id of ids) {
      expect((await card(id)).stale).toBe(false);
      expect((await confirm(id)).result).toBe('applied');
    }
  });

  it('a target proposed while nothing was followed is refused once something is', async () => {
    const { id: watch, listing } = await watched();
    twoVariants(listing);
    // The watch has its currency from an earlier read, so a target can be proposed on it.
    chat.db.orm.update(schema.watch).set({ currency: 'CAD' }).run();
    chat.watches.setListingRole(A, watch, listing, 'exclude');
    const ids = [
      await targeting(watch),
      await updating(watch, { status: 'pause' }),
      await updating(watch, { target_price: 'clear' }),
    ] as const;
    const [target, pause, clear] = ids;
    for (const id of ids) {
      expect(store.proposal(A, id)?.proposal).toMatchObject({ before: { listingIds: [] } });
      expect(await card(id)).toMatchObject({ stale: false, wouldRefuse: null });
    }
    switched(watch, listing);
    await refusedAsShown(target, 'watch_changed', null);
    // A pause and a clear are not about a listing.
    for (const id of [clear, pause]) {
      expect((await card(id)).stale).toBe(false);
      expect((await confirm(id)).result).toBe('applied');
    }
  });

  it('a target proposed while nothing was followed applies while nothing is', async () => {
    const { id: watch, listing } = await watched();
    chat.db.orm.update(schema.watch).set({ currency: 'CAD' }).run();
    chat.watches.setListingRole(A, watch, listing, 'exclude');
    const id = await targeting(watch);
    expect((await card(id)).stale).toBe(false);
    expect((await confirm(id, CAD(80_000))).result).toBe('applied');
  });

  it('a target on a name whose variant was switched is changed too', async () => {
    const { id: watch, lookup } = named();
    const { listingId } = await lookup();
    twoVariants(listingId);
    const id = await targeting(watch);
    switched(watch, listingId);
    expect((await card(id)).stale).toBe(true);
    expect((await confirm(id, CAD(80_000))).refusalCode).toBe('watch_changed');
  });

  it('a target applies though one more store was linked since', async () => {
    const { id: watch, lookup } = named();
    await lookup();
    const other = await chat.found({}, { url: urlOf('b') });
    const id = await targeting(watch);
    follow(watch, other);
    expect((await card(id)).stale).toBe(false);
    expect((await confirm(id, CAD(80_000))).result).toBe('applied');
    expect(chat.watches.get(A, watch).watch.rules.targetPrice).toEqual(CAD(80_000));
  });

  it('a target is refused when one of two listings it was about is gone, the other kept', async () => {
    const { id: watch, listing } = await watched();
    const other = await chat.found({}, { url: urlOf('b') });
    follow(watch, other);
    const id = await targeting(watch);
    chat.watches.setListingRole(A, watch, other, 'exclude');
    expect(chat.watches.get(A, watch).listings[0]).toMatchObject({
      listingId: listing,
      role: 'tracked',
    });
    expect((await card(id)).stale).toBe(true);
    expect((await confirm(id, CAD(80_000))).refusalCode).toBe('watch_changed');
  });

  it('a target is refused when one of the listings is excluded, or demoted by a lookup', async () => {
    const { id: watch, lookup } = named('Widget Pro', 'Widget Pro 2 Max');
    const { listingId } = await lookup();
    const other = await chat.found({}, { url: urlOf('b') });
    const candidate = await targeting(watch);
    chat.db.orm
      .insert(schema.watchListing)
      .values({
        profileId: A,
        watchId: watch,
        listingId: other,
        role: 'candidate',
        addedBy: 'user',
      })
      .run();
    // A candidate is not followed: neither its coming nor its going is a change.
    const beside = await targeting(watch);
    chat.watches.setListingRole(A, watch, other, 'exclude');
    expect((await card(beside)).stale).toBe(false);
    expect((await lookup()).role).toBe('candidate');
    expect((await confirm(candidate, null)).refusalCode).toBe('watch_changed');
    chat.watches.setListingRole(A, watch, listingId, 'track');
    expect((await card(beside)).stale).toBe(false);
    chat.watches.setListingRole(A, watch, listingId, 'exclude');
    expect((await confirm(beside, null)).refusalCode).toBe('watch_changed');
  });

  it('the model is told no listing id by it', async () => {
    const { id: watch } = await watched();
    const { json } = await chat.call('update_watch', {
      watch_id: watch,
      status: 'pause',
      target_price: 'keep',
    });
    expect(Object.keys(json.would_store).sort()).toEqual([
      'drop_basis_points',
      'restock_alert',
      'status',
      'target_price',
      'watch_id',
    ]);
    expect(JSON.stringify(json)).not.toMatch(/listing/i);
  });
});

describe('the words are the route’s own (R9)', () => {
  it('says whether a watch was made or was there already, and what target price it held', async () => {
    const listing = await chat.found();
    const ids = [creating(listing, 'ask'), creating(listing, 'ask'), creating(listing)];
    const answers = [await confirm(ids[0] as number, CAD(90_000))];
    for (const id of ids.slice(1)) answers.push(await confirm(id));
    const target = { price: CAD(90_000) };
    const THERE = 'You already watch this. It was left as it was.';
    expect(answers.map((a) => [a.applied, a.message])).toEqual([
      [{ watchId: 1, created: true, targetPriceStored: true, target }, 'The watch was added.'],
      [{ watchId: 1, created: false, targetPriceStored: null, target }, THERE],
      [{ watchId: 1, created: false, targetPriceStored: null, target }, THERE],
    ]);
    expect(chat.watches.get(A, 1).watch.rules.targetPrice).toEqual(CAD(90_000));
    // The same words, and the target as it was then, when the card is opened again.
    chat.watches.update(A, 1, { targetPrice: CAD(10_000) });
    for (const [i, id] of ids.entries()) {
      const { message, applied } = answers[i] as (typeof answers)[number];
      expect(await card(id)).toMatchObject({ message, applied });
    }
  });

  it('has one plain sentence per code for a card that cannot be confirmed', () => {
    expect(Object.keys(CANNOT_CONFIRM_WORDS).sort()).toEqual(Object.keys(REFUSED_WORDS).sort());
    for (const [code, words] of Object.entries(CANNOT_CONFIRM_WORDS)) {
      expect(words, code).toMatch(/^This (can no longer|cannot) be confirmed[^<>_]{0,140}\.$/);
      expect(words, code).not.toMatch(/the person|used up|was changed\./i);
      expect(cannotConfirmWords(code)).toBe(words);
    }
    for (const code of ['a_later_code', 'constructor']) {
      expect(cannotConfirmWords(code)).toBe('This can no longer be confirmed.');
    }
  });

  it('says a decided one whose record is no longer read in words that are still true', async () => {
    const at = chat.world.clock.iso;
    const { id } = chat.db.orm
      .insert(schema.chatProposal)
      .values({
        profileId: A,
        conversationId: talk,
        proposal: {},
        state: 'pending',
        createdAt: at,
        expiresAt: new Date(chat.world.clock.ms + 1).toISOString(),
      })
      .returning({ id: schema.chatProposal.id })
      .get();
    const set = (values: object) =>
      chat.db.orm
        .update(schema.chatProposal)
        .set(values)
        .where(eq(schema.chatProposal.id, id))
        .run();
    set({ state: 'applying', claimedAt: at });
    set({ state: 'applied', decidedAt: at, outcome: { watch: 'seven' } });
    expect(await confirm(id)).toMatchObject({ applied: null, message: 'This was done.' });
  });

  it('says of a watch that was already so that it was, not that it was changed', async () => {
    const { id: watch } = await watched();
    chat.watches.update(A, watch, { paused: true, targetPrice: CAD(80_000) });
    const SAME = 'The watch was already set this way.';
    for (const [id, given] of [
      [await updating(watch, { status: 'pause' }), undefined],
      [await targeting(watch), CAD(80_000)],
      [await updating(watch, { status: 'pause', target_price: 'ask' }), CAD(80_000)],
    ] as const) {
      expect(await confirm(id, given)).toMatchObject({ result: 'applied', message: SAME });
      expect((await card(id)).message).toBe(SAME);
    }
    const CHANGED = 'The watch was changed.';
    expect((await confirm(await targeting(watch), CAD(70_000))).message).toBe(CHANGED);
    expect((await confirm(await updating(watch, { status: 'resume' }))).message).toBe(CHANGED);
    // The last rule cleared: the default drop takes its place.
    chat.watches.update(A, watch, { dropBasisPoints: null });
    const cleared = await updating(watch, { target_price: 'clear' });
    expect((await confirm(cleared)).message).toBe(CHANGED);
    expect((await confirm(await updating(watch, { target_price: 'clear' }))).message).toBe(SAME);
  });

  it('never advises to try a refused suggestion again: it is used up', async () => {
    chat.market = null;
    const id = creating(await chat.found());
    const { message } = await confirm(id);
    expect(message).toBe(REFUSED_WORDS.market_not_set);
    chat.market = { country: 'CA', currency: 'CAD', language: 'en' };
    expect(await confirm(id)).toMatchObject({ result: 'refused', message });
    for (const code of [
      'market_not_set',
      'watch_lookup_pending',
      'listing_not_watchable',
    ] as const) {
      expect(REFUSED_WORDS[code]).toContain('this suggestion is used up');
    }
    // Two currencies among its listings is not that no price was read.
    expect(REFUSED_WORDS.no_currency_yet).not.toMatch(/read yet/);
  });

  it('has one plain sentence per refusal, none of them a hint for a model', async () => {
    const { id: watch } = await watched();
    const id = await updating(watch);
    chat.watches.update(A, watch, { paused: true });
    const { text } = await post(`${id}/confirm`);
    expect(text).not.toMatch(/the person|hint|whatTheEngineSaw/i);
    for (const [code, words] of Object.entries(REFUSED_WORDS)) {
      expect(words, code).toMatch(/^[A-Z][^<>_]{10,160}\.$/);
      expect(words, code).not.toMatch(/the person/i);
      expect(refusedWords(code)).toBe(words);
    }
    // A code this version does not know, or a name every object has.
    for (const code of ['a_later_code', 'constructor', null]) {
      expect(refusedWords(code)).toBe('This could not be done. Nothing was changed.');
    }
  });
});

describe('dismiss (R10)', () => {
  it('dismisses a pending one, once, and nothing can confirm it after', async () => {
    const id = creating(await chat.found());
    const count = writes();
    const answer = await decided('dismiss', id);
    expect(answer).toEqual({
      id,
      result: 'dismissed',
      message: 'You dismissed this. Nothing was changed.',
      applied: null,
      refusalCode: null,
    });
    expect(await decided('dismiss', id)).toEqual(answer);
    expect(await confirm(id)).toEqual(answer);
    expect(count()).toBe(0);
  });

  it('does not stop one that is being applied', async () => {
    const { id: watch } = await watched();
    const id = await updating(watch);
    vi.spyOn(store, 'finish').mockImplementationOnce(busy);
    const answer = confirm(id);
    await chat.world.advance(0);
    expect(await decided('dismiss', id)).toMatchObject({ result: 'applying' });
    await chat.world.advance(FINISH_PAUSE_MS);
    expect((await answer).result).toBe('applied');
  });
});
