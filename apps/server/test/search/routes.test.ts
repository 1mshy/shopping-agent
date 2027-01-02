// P2-6b: the search API (S§5.6, S§5.12, S§5.13, S§5.15). First through the assembled app (the
// session guard, CSRF and the mount), then the sub-app on scripted searches, with the profile taken
// from a test header so that one profile's runs can be asked for by another.

import { MAX_INPUT_CHARACTERS } from '@agentic-dasher/core';
import { openDatabase, schema } from '@agentic-dasher/db';
import {
  type SearchIntent,
  type SearchListPage,
  type SearchOrigin,
  type SearchRunResponse,
  StartSearchResponse,
} from '@agentic-dasher/shared';
import { sql } from 'drizzle-orm';
import type { Context } from 'hono';
import { afterEach, describe, expect, it } from 'vitest';
import { type AppEnv, sessionOf } from '../../src/auth/index.ts';
import { createSearchService } from '../../src/search/index.ts';
import { createSearchRoutes } from '../../src/search/routes.ts';
import { MAX_QUEUED_PER_PROFILE } from '../../src/search/service.ts';
import type { SearchService } from '../../src/search/types.ts';
import { call, type Harness, harness, setUp } from '../auth/harness.ts';
import { CA, hits, SEC, World } from './harness.ts';
import { SseReader } from './stream/sse.ts';

const ENGINE = 'searxng:duckduckgo';
const page = (host: string) => `https://${host}.example.ca/products/widget-pro`;
const MARKET_ENV = { MARKET_COUNTRY: 'CA', MARKET_CURRENCY: 'CAD', MARKET_LANGUAGE: 'en' };

describe('the search routes in the assembled app (S§5.13)', () => {
  let h: Harness;
  let svc: SearchService;
  afterEach(() => h.dispose());

  function build(): Harness {
    return harness({
      env: MARKET_ENV,
      search: ({ db, now }) => {
        svc = createSearchService({
          db,
          now,
          market: () => CA,
          fetcher: { get: () => Promise.reject(new Error('no network in tests')) },
        });
        return createSearchRoutes({
          db,
          search: svc,
          now,
          profileId: (c) => sessionOf(c as Context<AppEnv>).profileId,
        });
      },
    });
  }

  it('answers nothing without a session', async () => {
    h = build();
    await setUp(h);
    for (const [path, method] of [
      ['/api/search', 'GET'],
      ['/api/search/1', 'GET'],
      ['/api/search/1/events', 'GET'],
    ] as const) {
      expect((await call(h.app, path, { method })).status, path).toBe(401);
    }
    const post = await call(h.app, '/api/search', { body: { input: 'Widget Pro' } });
    expect(post.status).toBe(401);
  });

  it('refuses a cross-site request, a write without the CSRF headers included', async () => {
    h = build();
    const token = await setUp(h);
    const bare = await call(h.app, '/api/search', {
      body: { input: 'Widget Pro' },
      cookie: token,
      headers: { Origin: '', 'Content-Type': '' },
    });
    expect(bare.status).toBe(403);
    const cancel = await call(h.app, '/api/search/1/cancel', {
      method: 'POST',
      cookie: token,
      origin: 'http://localhost',
      headers: { Origin: 'https://evil.example', 'Content-Type': '' },
    });
    expect(cancel.status).toBe(403);
    const stream = await call(h.app, '/api/search/1/events', {
      cookie: token,
      headers: { 'Sec-Fetch-Site': 'cross-site' },
    });
    expect(stream.status).toBe(403);
  });

  it('starts a search, shows it, streams it, and lists it for the signed-in person', async () => {
    h = build();
    const token = await setUp(h);
    const res = await call(h.app, '/api/search', { body: { input: 'Widget Pro' }, cookie: token });
    expect(res.status).toBe(201);
    const started = StartSearchResponse.parse(await res.json());
    await svc.settled(started.searchRunId);
    const view = (await (
      await call(h.app, `/api/search/${started.searchRunId}`, { cookie: token })
    ).json()) as SearchRunResponse;
    expect(view).toMatchObject({
      id: started.searchRunId,
      status: 'completed',
      input: 'Widget Pro',
      origin: 'user',
    });
    const stream = await call(h.app, `/api/search/${started.searchRunId}/events`, {
      cookie: token,
    });
    expect(stream.status).toBe(200);
    const reader = new SseReader(stream.body);
    for (let i = 0; i < 50 && !reader.done; i++) await reader.next();
    expect(reader.messages().at(-1)).toMatchObject({ event: 'end' });
    const list = (await (
      await call(h.app, '/api/search', { cookie: token })
    ).json()) as SearchListPage;
    expect(list.items.map((i) => i.id)).toEqual([started.searchRunId]);
    // Who started each (P2-8b1): this route the person, a chat's assistant through the service.
    const chat = svc.start({ input: 'Widget Pro', profileId: 1, origin: 'chat' });
    if (!chat.ok) throw new Error(chat.code);
    const id = chat.searchRunId;
    const both = (await (
      await call(h.app, '/api/search', { cookie: token })
    ).json()) as SearchListPage;
    expect(both.items.map((i) => [i.id, i.origin])).toEqual([
      [id, 'chat'],
      [started.searchRunId, 'user'],
    ]);
    // While it runs and once it has ended.
    const one = async () =>
      (await (
        await call(h.app, `/api/search/${id}`, { cookie: token })
      ).json()) as SearchRunResponse;
    expect((await one()).origin).toBe('chat');
    await svc.settled(id);
    expect(await one()).toMatchObject({ status: 'completed', origin: 'chat' });
  });
});

describe('the search routes (S§5.6, S§5.12)', () => {
  let w: World;
  afterEach(() => w.dispose());

  const as = (profile: number, json = false): Record<string, string> => ({
    'x-profile': String(profile),
    ...(json ? { 'content-type': 'application/json' } : {}),
  });

  function setup(svc = w.build()) {
    w.db.orm.run(sql`insert into profile (id) values (2) on conflict (id) do nothing`);
    const app = createSearchRoutes({
      db: w.db,
      search: svc,
      timers: w.timers,
      now: w.clock.now,
      monotonic: w.clock.now,
      profileId: (c) => Number(c.req.header('x-profile') ?? '1'),
    });
    const post = (path: string, body: unknown, profile = 1) =>
      app.request(path, {
        method: 'POST',
        headers: as(profile, true),
        body: typeof body === 'string' ? body : JSON.stringify(body),
      });
    const get = (path: string, profile = 1) => app.request(path, { headers: as(profile) });
    return { svc, app, post, get };
  }

  async function started(res: Response): Promise<number> {
    expect(res.status).toBe(201);
    return StartSearchResponse.parse(await res.json()).searchRunId;
  }

  it('starts a search for the caller, running or queued, and refuses as the service does', async () => {
    w = new World();
    w.webAnswers.set('Widget Pro', { outcome: { hits: hits(ENGINE, page('a')) } });
    w.reads.set(page('a'), [{ hang: true, fail: 'no_price' }]);
    const { post } = setup(w.build({ limits: { maxSearches: 1 } }));
    const first = await post('/search', { input: 'Widget Pro' }, 2);
    expect(await first.clone().json()).toMatchObject({ status: 'running' });
    const id = await started(first);
    expect(w.run(id)?.profileId).toBe(2);
    expect(await (await post('/search', { input: 'Widget Pro' })).json()).toMatchObject({
      status: 'queued',
    });
    for (const input of ['', '   ']) {
      const res = await post('/search', { input });
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({
        error: { code: 'invalid_input', message: 'Enter one product name, link or barcode.' },
      });
    }
    for (const body of [
      '{',
      { input: 'x', profileId: 2 },
      // Who started it is the route's to say.
      { input: 'x', origin: 'chat' },
      { input: 'x', origin: 'user' },
      { input: 7 },
      {},
    ]) {
      const res = await post('/search', body);
      expect(res.status, JSON.stringify(body)).toBe(400);
      expect(await res.json()).toMatchObject({ error: { code: 'invalid' } });
    }
    expect(MAX_INPUT_CHARACTERS).toBe(1_000);
    const long = await post('/search', { input: 'x'.repeat(MAX_INPUT_CHARACTERS + 1) });
    expect(long.status).toBe(400);
  });

  it('answers 409 without a market, and 503 when the database is busy or refuses the save', async () => {
    w = new World();
    const { post } = setup(w.build({ market: () => null }));
    const none = await post('/search', { input: 'Widget Pro' });
    expect(none.status).toBe(409);
    expect(await none.json()).toMatchObject({ error: { code: 'market_not_set' } });
    const { post: post2 } = setup(w.build());
    w.readOnly(true);
    const refused = await post2('/search', { input: 'Widget Pro' });
    expect(refused.status).toBe(503);
    expect(await refused.json()).toMatchObject({ error: { code: 'storage_failed' } });
    w.readOnly(false);
    // Another connection holds the write lock past the save's 250 ms wait.
    const other = openDatabase(w.tmp.file);
    other.exec('BEGIN IMMEDIATE');
    try {
      const busy = await post2('/search', { input: 'Widget Pro' });
      expect(busy.status).toBe(503);
      expect(await busy.json()).toMatchObject({ error: { code: 'busy' } });
    } finally {
      other.exec('ROLLBACK');
      other.close();
    }
  });

  it("shows a run's state and stored result to its profile only", async () => {
    w = new World();
    w.webAnswers.set('Widget Pro', { outcome: { hits: hits(ENGINE, page('a')) } });
    w.reads.set(page('a'), [{ read: { title: 'Widget Pro', sticker: 4_999 } }]);
    const { post, get } = setup();
    const id = await started(await post('/search', { input: 'Widget Pro' }));
    await w.finish(id);
    const res = await get(`/search/${id}`);
    expect(res.status).toBe(200);
    const view = (await res.json()) as SearchRunResponse;
    expect(view).toMatchObject({
      id,
      status: 'completed',
      input: 'Widget Pro',
      market: CA,
      intent: { name: 'Widget Pro', currency: 'CAD' },
      coverage: { sources: expect.any(Array) },
      result: { kind: 'ranked', rulesOnly: true, clarify: { ask: false } },
      createdAt: expect.any(String),
      endedAt: expect.any(String),
      cancelRequestedAt: null,
      refines: null,
    });
    for (const [path, profile] of [
      [`/search/${id}`, 2],
      [`/search/${id}/events`, 2],
      [`/search/${id + 100}`, 1],
      ['/search/abc', 1],
      ['/search/0', 1],
    ] as const) {
      const other = await get(path, profile);
      expect(other.status, `${path} as ${profile}`).toBe(404);
      expect(await other.json()).toMatchObject({ error: { code: 'not_found' } });
    }
  });

  it('shows a failure as a code and a fixed message, never the error text', async () => {
    w = new World();
    const { get } = setup();
    const id = w.db.orm
      .insert(schema.searchRun)
      .values({
        profileId: 1,
        intent: null,
        mode: 'fast',
        budget: { deadlineMs: 40_000 },
        status: 'failed',
        coverage: { sources: [] },
        result: {
          kind: 'failed',
          code: 'crashed',
          detail: 'boom (InternalSecretError) at /srv/x.ts',
        },
        runId: null,
        input: 'Widget Pro',
        country: 'CA',
        currency: 'CAD',
        language: 'en',
        createdAt: w.clock.iso,
        endedAt: w.clock.iso,
        cancelRequestedAt: null,
      })
      .returning({ id: schema.searchRun.id })
      .get().id;
    const res = await get(`/search/${id}`);
    const text = await res.text();
    expect(text).not.toMatch(/InternalSecretError|srv|boom/);
    expect(JSON.parse(text)).toMatchObject({
      result: { kind: 'failed', code: 'crashed', message: expect.any(String) },
    });
  });

  it('cancels idempotently, for the profile that owns the run only', async () => {
    w = new World();
    w.webAnswers.set('Widget Pro', { outcome: { hits: hits(ENGINE, page('a')) } });
    w.reads.set(page('a'), [{ hang: true, fail: 'no_price' }]);
    const { post, get } = setup();
    const id = await started(await post('/search', { input: 'Widget Pro' }));
    await w.advance(SEC);
    const stranger = await post(`/search/${id}/cancel`, {}, 2);
    expect(stranger.status).toBe(404);
    expect(w.run(id)?.cancelRequestedAt).toBeNull();
    const first = await post(`/search/${id}/cancel`, {});
    expect(first.status).toBe(200);
    expect(await first.json()).toEqual({ ok: true, status: 'running' });
    // The run shows when it was asked to stop, before it has ended and after (P2-W4d).
    const at = w.clock.iso;
    w.readOnly(true);
    await w.advance(50);
    expect(await (await get(`/search/${id}`)).json()).toMatchObject({ cancelRequestedAt: at });
    expect(w.run(id)).toMatchObject({ status: 'running', endedAt: null, cancelRequestedAt: at });
    w.readOnly(false);
    await w.finish(id);
    expect(w.run(id)?.cancelRequestedAt).toBe(at);
    const again = await post(`/search/${id}/cancel`, {});
    expect(again.status).toBe(200);
    expect(await again.json()).toEqual({ ok: false, status: 'cancelled' });
    expect(w.run(id)?.status).toBe('cancelled');
  });

  it("lists the profile's runs newest first, paged by a cursor, with the headline's price and store", async () => {
    w = new World();
    w.webAnswers.set('Widget Pro', { outcome: { hits: hits(ENGINE, page('a')) } });
    w.reads.set(page('a'), [{ read: { title: 'Widget Pro', sticker: 4_999 } }]);
    const { svc, get } = setup();
    const ids: number[] = [];
    for (const input of ['Widget Pro', 'first thing', 'second thing']) {
      const s = svc.start({ input, profileId: 1, origin: 'user' });
      if (!s.ok) throw new Error('not started');
      await w.finish(s.searchRunId);
      ids.push(s.searchRunId);
    }
    const theirs = svc.start({ input: 'theirs', profileId: 2, origin: 'user' });
    if (!theirs.ok) throw new Error('not started');
    await w.finish(theirs.searchRunId);
    const one = (await (await get('/search?limit=2')).json()) as SearchListPage;
    expect(one.items.map((i) => i.id)).toEqual([ids[2], ids[1]]);
    expect(one.next).toBe(ids[1]);
    const two = (await (await get(`/search?limit=2&before=${one.next}`)).json()) as SearchListPage;
    expect(two.items.map((i) => i.id)).toEqual([ids[0]]);
    expect(two.next).toBeNull();
    expect(two.items[0]).toEqual({
      id: ids[0],
      input: 'Widget Pro',
      origin: 'user',
      status: 'completed',
      createdAt: expect.any(String),
      endedAt: expect.any(String),
      headline: { price: { amountMinor: 4_999, currency: 'CAD' }, host: 'a.example.ca' },
    });
    expect(one.items[0]?.headline).toBeNull();
    for (const bad of ['limit=0', 'limit=101', 'limit=x', 'before=-1', 'other=1']) {
      expect((await get(`/search?${bad}`)).status, bad).toBe(400);
    }
  });

  it('lists in a constant number of queries, whatever the page size', async () => {
    w = new World();
    const { get } = setup();
    const run = schema.searchRun;
    for (let i = 0; i < 300; i++) {
      w.db.orm
        .insert(run)
        .values({
          profileId: 1,
          intent: null,
          mode: 'fast',
          budget: { deadlineMs: 40_000 },
          status: 'queued',
          coverage: null,
          result: null,
          runId: null,
          input: `thing ${i}`,
          country: 'CA',
          currency: 'CAD',
          language: 'en',
          createdAt: w.clock.iso,
          endedAt: null,
          cancelRequestedAt: null,
        })
        .run();
    }
    const client = (w.db.orm as unknown as { $client: { prepare: (s: string) => unknown } })
      .$client;
    const prepare = client.prepare.bind(client);
    let statements = 0;
    client.prepare = (s: string) => {
      statements += 1;
      return prepare(s);
    };
    try {
      const page = (await (await get('/search?limit=100')).json()) as SearchListPage;
      expect(page.items).toHaveLength(100);
    } finally {
      client.prepare = prepare;
    }
    expect(statements).toBeLessThanOrEqual(2);
  });

  describe('a refinement (the answer to a chip)', () => {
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
    const chip = {
      ask: true,
      attribute: 'Storage',
      attributeKey: 'storage',
      options: [
        { value: '128 GB', offers: 2, stores: 2, median: { amountMinor: 79_901, currency: 'CAD' } },
        { value: '256 GB', offers: 2, stores: 2, median: { amountMinor: 99_903, currency: 'CAD' } },
      ],
      spreadBp: 2_503,
      default: 'show_all_grouped',
    };

    function stored(clarify: unknown, profileId = 1, startedBy: SearchOrigin = 'user'): number {
      return w.db.orm
        .insert(schema.searchRun)
        .values({
          profileId,
          intent,
          mode: 'fast',
          budget: { deadlineMs: 40_000 },
          status: 'completed',
          coverage: { sources: [] },
          result: {
            kind: 'ranked',
            rulesOnly: true,
            clarify,
            result: {
              currency: 'CAD',
              market: 'CA',
              basis: 'item',
              headline: null,
              noHeadline: 'no_listings',
              groups: { exact: [], substitute: [], used: [] },
              apart: [],
            },
          },
          runId: null,
          input: 'Widget Pro',
          country: 'CA',
          currency: 'CAD',
          language: 'en',
          createdAt: w.clock.iso,
          endedAt: w.clock.iso,
          cancelRequestedAt: null,
          origin: startedBy,
        })
        .returning({ id: schema.searchRun.id })
        .get().id;
    }

    it('is whose the search it refines is: a chat’s stays a chat’s', async () => {
      w = new World();
      const { post } = setup();
      const pick = { attribute: 'Storage', value: '256 GB' };
      for (const startedBy of ['chat', 'user'] as const) {
        const refined = stored(chip, 1, startedBy);
        const id = await started(await post(`/search/${refined}/refine`, pick));
        expect(w.run(id)?.origin).toBe(startedBy);
        await w.finish(id);
        expect(w.run(id)?.origin).toBe(startedBy);
      }
      const asked = await post(`/search/${stored(chip)}/refine`, { ...pick, origin: 'chat' });
      expect(asked.status).toBe(400);
    });

    it('is refused for a search whose origin this version does not know, which reads as null', async () => {
      w = new World();
      const { svc, post, get } = setup();
      // Raw SQL can store one, as a later version might; no code here writes it.
      const id = stored(chip, 1, 'feed' as SearchOrigin);
      expect(svc.get(id)?.origin).toBeNull();
      const one = (await (await get(`/search/${id}`)).json()) as SearchRunResponse;
      expect(one).toMatchObject({ id, input: 'Widget Pro', origin: null });
      const { items } = (await (await get('/search')).json()) as SearchListPage;
      expect(items.map((i) => [i.id, i.origin])).toEqual([[id, null]]);
      const refine = await post(`/search/${id}/refine`, { attribute: 'Storage', value: '256 GB' });
      expect(refine.status).toBe(400);
      expect(await refine.json()).toMatchObject({ error: { code: 'not_offered' } });
      const start = svc.start({ input: 'Widget Pro', origin: 'feed' as SearchOrigin });
      expect(start).toMatchObject({ ok: false, code: 'storage_failed' });
      expect(w.db.orm.select().from(schema.searchRun).all()).toHaveLength(1);
    });

    it('starts a new run on the stored intent plus the picked must-have, with no model call, linked', async () => {
      w = new World();
      let interpreted = 0;
      const { post, get } = setup(
        w.build({
          models: {
            interpret: async () => {
              interpreted += 1;
              throw new Error('not to be called');
            },
          },
        }),
      );
      const origin = stored(chip);
      const id = await started(
        await post(`/search/${origin}/refine`, { attribute: 'Storage', value: '256 GB' }),
      );
      expect(id).not.toBe(origin);
      await w.finish(id);
      expect(interpreted).toBe(0);
      expect(w.intent(id)).toEqual({
        ...intent,
        mustHave: [{ attribute: 'storage', value: '256 GB' }],
      });
      expect(w.run(id)?.input).toBe('Widget Pro');
      const view = (await (await get(`/search/${id}`)).json()) as SearchRunResponse;
      expect(view.refines).toBe(origin);
    });

    it('accepts a refine after a change of language alone: the new run searches under the language set now', async () => {
      w = new World();
      const { post } = setup(w.build({ market: () => ({ ...CA, language: 'fr' }) }));
      const origin = stored(chip);
      expect(w.run(origin)).toMatchObject({ country: 'CA', currency: 'CAD', language: 'en' });
      const res = await post(`/search/${origin}/refine`, { attribute: 'Storage', value: '256 GB' });
      const id = await started(res);
      expect(w.run(id)).toMatchObject({ country: 'CA', currency: 'CAD', language: 'fr' });
      await w.finish(id);
      expect(w.intent(id).mustHave).toEqual([{ attribute: 'storage', value: '256 GB' }]);
    });

    it('accepts only an attribute and a value the chip offered', async () => {
      w = new World();
      const { post } = setup();
      const origin = stored(chip);
      const runs = () => w.db.orm.select().from(schema.searchRun).all().length;
      const before = runs();
      for (const body of [
        { attribute: 'Storage', value: '512 GB' },
        { attribute: 'Capacity', value: '256 GB' },
        { attribute: 'storage', value: '256 GB' },
        { attribute: 'Storage', value: '256 gb' },
        { attribute: 'Colour', value: 'Black' },
      ]) {
        const res = await post(`/search/${origin}/refine`, body);
        expect(res.status, JSON.stringify(body)).toBe(400);
        expect(await res.json()).toMatchObject({ error: { code: 'not_offered' } });
      }
      const asked = stored({ ask: false, reason: 'spread_under_threshold' });
      const none = await post(`/search/${asked}/refine`, { attribute: 'Storage', value: '256 GB' });
      expect(none.status).toBe(400);
      const theirs = stored(chip, 2);
      const stranger = await post(`/search/${theirs}/refine`, {
        attribute: 'Storage',
        value: '256 GB',
      });
      expect(stranger.status).toBe(404);
      const shape = await post(`/search/${origin}/refine`, { attribute: 'Storage' });
      expect(shape.status).toBe(400);
      // Nothing refused started a run.
      expect(runs()).toBe(before + 2);
    });
  });

  it('queues at most 8 searches per profile: one more is refused busy and saves nothing', async () => {
    w = new World();
    w.webAnswers.set('Widget Pro', { outcome: { hits: hits(ENGINE, page('a')) } });
    w.reads.set(
      page('a'),
      Array.from({ length: 20 }, () => ({ hang: true as const, fail: 'no_price' as const })),
    );
    const { post } = setup(w.build({ limits: { maxSearches: 2 } }));
    expect(MAX_QUEUED_PER_PROFILE).toBe(8);
    const runs = () => w.db.orm.select().from(schema.searchRun).all().length;
    const ids: number[] = [];
    const statuses: string[] = [];
    for (let i = 0; i < 10; i++) {
      const res = await post('/search', { input: 'Widget Pro' });
      expect(res.status).toBe(201);
      const body = StartSearchResponse.parse(await res.json());
      ids.push(body.searchRunId);
      statuses.push(body.status);
    }
    expect(statuses).toEqual(['running', 'running', ...Array(8).fill('queued')]);
    const saved = runs();
    const over = await post('/search', { input: 'Widget Pro' });
    expect(over.status).toBe(503);
    expect(await over.json()).toMatchObject({ error: { code: 'busy' } });
    expect(runs()).toBe(saved);
    // Another profile's queue is its own.
    expect(await (await post('/search', { input: 'Widget Pro' }, 2)).json()).toMatchObject({
      status: 'queued',
    });
    // One ends: the first queued starts, and there is room in the queue for one more.
    await post(`/search/${ids[0]}/cancel`, {});
    await w.finish(ids[0] as number);
    expect(w.run(ids[2] as number)?.status).toBe('running');
    const again = await post('/search', { input: 'Widget Pro' });
    expect(again.status).toBe(201);
    expect(await again.json()).toMatchObject({ status: 'queued' });
    expect((await post('/search', { input: 'Widget Pro' })).status).toBe(503);
  });

  it('limits streams per profile (429), and another profile keeps its own allowance', async () => {
    w = new World();
    w.webAnswers.set('Widget Pro', { outcome: { hits: hits(ENGINE, page('a')) } });
    w.reads.set(page('a'), [{ hang: true, fail: 'no_price' }]);
    const { post, get } = setup();
    const mine = await started(await post('/search', { input: 'Widget Pro' }));
    const theirs = await started(await post('/search', { input: 'Widget Pro' }, 2));
    const open: Response[] = [];
    for (let i = 0; i < 16; i++) {
      const res = await get(`/search/${mine}/events`);
      expect(res.status).toBe(200);
      open.push(res);
    }
    const over = await get(`/search/${mine}/events`);
    expect(over.status).toBe(429);
    expect(await over.json()).toMatchObject({ error: { code: 'too_many_streams' } });
    expect((await get(`/search/${theirs}/events`, 2)).status).toBe(200);
  });
});
