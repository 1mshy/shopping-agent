// P2-8b2a: the chat's conversations over HTTP (G1), their stream (D2) and how a reply's placeholders
// are filled (D1): in the assembled app for the session, CSRF and the mount, then the sub-app.
import { openDatabase, schema } from '@agentic-dasher/db';
import {
  AnswerEnd,
  AnswerProgress,
  type ConversationPage,
  type ConversationResponse,
} from '@agentic-dasher/shared';
import type { Context } from 'hono';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../../src/app.ts';
import { type AppEnv, sessionOf } from '../../src/auth/index.ts';
import {
  CHAT_STREAMS_PER_PROFILE,
  createConversationRoutes,
} from '../../src/chat/conversation-routes.ts';
import { createChatRuns } from '../../src/chat/run.ts';
import { SENTENCES } from '../../src/chat/sentences.ts';
import { createChatStore } from '../../src/chat/store.ts';
import { createNotifyRoutes } from '../../src/notify/index.ts';
import { createSqliteRunStore } from '../../src/runs/index.ts';
import { createSearchRoutes } from '../../src/search/routes.ts';
import { createWatchRoutes } from '../../src/watches/index.ts';
import { call, type Harness, harness, setUp } from '../auth/harness.ts';
import { SEC } from '../search/harness.ts';
import { SseReader } from '../search/stream/sse.ts';
import { A, B, Chat, NO_CURRENCY, urlOf } from './harness.ts';
import { asks, lastReply, says, Talk } from './run-harness.ts';

const NO_REFS = { searchRunIds: [], proposalIds: [] };

describe('in the assembled app (S§5.13)', () => {
  let h: Harness;
  let chat: Chat;
  let app: Harness['app'];
  beforeEach(() => {
    h = harness();
    chat = new Chat();
    const { db, clock } = h;
    const profileId = (c: Context) => sessionOf(c as Context<AppEnv>).profileId;
    const { search, watches } = chat;
    const store = createChatStore({ db, now: clock.now });
    const runStore = createSqliteRunStore({ db, now: clock.now });
    const runs = createChatRuns({
      ...{ db, now: clock.now, chat: store, runStore, search, watches },
      market: () => null,
      endpointFor: () => null,
    });
    app = createApp({
      version: '1',
      startedAt: clock.now(),
      migrationLevel: 1,
      dbOk: () => true,
      rssBytes: () => 1,
      now: clock.now,
      auth: h.auth,
      settings: h.settings,
      routes: {
        notify: createNotifyRoutes({ channels: {} as never, profileId }),
        watches: createWatchRoutes({
          ...{ db, watches, now: clock.now, profileId },
          refresh: () => ({ runId: 1, joined: false }),
        }),
        search: createSearchRoutes({ db, search, profileId }),
        conversations: createConversationRoutes({
          ...{ db, chat: store, runs, search, watches, profileId },
        }),
      },
    });
  });
  afterEach(() => {
    chat.dispose();
    h.dispose();
  });

  it('answers nothing without a session, and no write from another site', async () => {
    const cookie = await setUp(h);
    const routes = [
      ['GET', ''],
      ['POST', ''],
      ['GET', '/1'],
      ['DELETE', '/1'],
      ['POST', '/1/messages'],
      ['POST', '/1/cancel'],
      ['GET', '/1/events'],
    ] as const;
    for (const [method, path] of routes) {
      const url = `/api/chat/conversations${path}`;
      const body = method === 'POST' ? { body: {} } : {};
      expect((await call(app, url, { method, ...body })).status, `${method} ${path}`).toBe(401);
      if (method === 'GET') continue;
      const headers = { Origin: 'https://evil.example' };
      const crossed = await call(app, url, { method, ...body, cookie, headers });
      expect(crossed.status, `${method} ${path}`).toBe(403);
    }
    expect(h.db.orm.select().from(schema.chatConversation).all()).toEqual([]);
  });

  it('serves the signed-in person', async () => {
    const cookie = await setUp(h);
    const url = '/api/chat/conversations';
    const made = await call(app, url, { body: {}, cookie });
    expect(made.status).toBe(201);
    const { conversationId } = (await made.json()) as { conversationId: number };
    const posted = await call(app, `${url}/${conversationId}/messages`, {
      body: { text: 'hi' },
      cookie,
    });
    expect(posted.status).toBe(201);
    const read = async () =>
      (await (
        await call(app, `${url}/${conversationId}`, { cookie })
      ).json()) as ConversationResponse;
    await vi.waitFor(async () => expect((await read()).messages).toHaveLength(2));
    expect(lastReply(await read()).segments).toEqual([
      { kind: 'text', text: SENTENCES.no_endpoint },
    ]);
    const gone = await call(app, `${url}/${conversationId}`, { method: 'DELETE', cookie });
    expect(gone.status).toBe(204);
  });
});

describe('the routes', () => {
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

  /** Runs `fn` while another connection holds the write lock. */
  async function locked<T>(fn: () => Promise<T>): Promise<T> {
    const other = openDatabase(t.world.tmp.file);
    other.exec('BEGIN IMMEDIATE');
    try {
      return await fn();
    } finally {
      other.close();
    }
  }

  it('answer another profile’s conversation as one that never existed', async () => {
    await t.ask(id, 'hi', says('Hi.'));
    for (const [method, path, body] of [
      ['GET', '', undefined],
      ['DELETE', '', undefined],
      ['POST', '/messages', { text: 'hi' }],
      ['POST', '/cancel', {}],
      ['GET', '/events', undefined],
    ] as const) {
      const theirs = await t.request(method, `/${id}${path}`, body, B);
      expect(theirs.status, `${method} ${path}`).toBe(404);
      const bytes = await theirs.text();
      for (const none of ['999', '0', 'x', '1.5', '99999999999999999999']) {
        const res = await t.request(method, `/${none}${path}`, body, B);
        expect([res.status, await res.text()]).toEqual([404, bytes]);
      }
    }
    expect(t.texts(id)).toEqual(['hi', 'Hi.']);
  });

  it('refuse a body that is not exactly the one asked for', async () => {
    const long = 'é'.repeat(8_001);
    for (const body of [
      ...[undefined, {}, { text: '' }, { text: 1 }, { text: long }, { text: 'a\0b' }],
      { text: 'hi', profileId: B },
    ]) {
      const res = await t.request('POST', `/${id}/messages`, body);
      expect(res.status, JSON.stringify(body)).toBe(400);
      expect(await res.json()).toMatchObject({ error: { code: 'invalid' } });
    }
    expect((await t.request('POST', '', { title: 'x' })).status).toBe(400);
    expect((await t.request('POST', `/${id}/cancel`, { all: true })).status).toBe(400);
    expect(t.texts(id)).toEqual([]);
    t.steps.push(says('Hi.'));
    await t.post(id, '😀'.repeat(8_000));
    await t.settle();
  });

  it('list the conversations newest first, by pages, each with the start of what was asked', async () => {
    const second = await t.open();
    const third = await t.open();
    const theirs = await t.open(B);
    await t.ask(id, `  what\n\nis ${'é'.repeat(90)}`, says('Hi.'));
    await t.ask(id, 'a later one', says('Hi.'));
    t.store.appendAssistant(A, second, { text: 'not the person’s', runId: null, refs: NO_REFS });
    await t.ask(third, 'short', says('Hi.'));
    const page = async (query = '', profileId = A) =>
      (await (await t.request('GET', query, undefined, profileId)).json()) as ConversationPage;
    const all = await page();
    expect(all.items.map((i) => [i.id, i.preview])).toEqual([
      [third, 'short'],
      [second, null],
      [id, `what is ${'é'.repeat(72)}…`],
    ]);
    expect(all.next).toBeNull();
    expect((await page('?limit=3')).next).toBeNull();
    const first = await page('?limit=2');
    expect([first.items.map((i) => i.id), first.next]).toEqual([[third, second], second]);
    const rest = await page(`?limit=2&before=${first.next}`);
    expect([rest.items.map((i) => i.id), rest.next]).toEqual([[id], null]);
    expect((await page('', B)).items.map((i) => i.id)).toEqual([theirs]);
    for (const bad of ['?limit=0', '?limit=101', '?before=x', '?all=1']) {
      expect((await t.request('GET', bad)).status, bad).toBe(400);
    }
  });

  it('take one message at a time from a profile, and save nothing of a second', async () => {
    const other = await t.open();
    t.steps.push(t.hangs);
    const { message } = await t.post(id, 'first');
    for (const where of [id, other]) {
      const res = await t.request('POST', `/${where}/messages`, { text: 'second' });
      expect(res.status).toBe(409);
      expect(await res.json()).toMatchObject({ error: { code: 'busy' } });
    }
    expect(t.texts(id)).toEqual(['first']);
    expect(t.texts(other)).toEqual([]);
    // In progress here, and not in the other conversation.
    expect((await t.read(id)).run).toEqual({ answers: message.id });
    expect((await t.read(other)).run).toBeNull();
    expect(await (await t.request('POST', `/${other}/cancel`, {})).json()).toEqual({ ok: false });
    // Another profile's run is its own.
    const theirs = await t.open(B);
    t.steps.push(says('Hi.'));
    expect((await t.request('POST', `/${theirs}/messages`, { text: 'hi' }, B)).status).toBe(201);
    await t.settle(B);
    await t.request('POST', `/${id}/cancel`, {});
    await t.settle();
    await t.ask(id, 'third', says('Hi.'));
    expect(t.texts(id)).toEqual(['first', SENTENCES.cancelled, 'third', 'Hi.']);
  });

  it('answer 503 when the database is locked: nothing saved, no run, no state guessed', async () => {
    const watch = t.watches.create(A, { input: 'Widget' }).watch.id;
    const pause = { status: 'pause', target_price: 'keep', target_price_minor: null };
    await t.ask(id, 'pause', asks([['update_watch', { watch_id: watch, ...pause }]]), says('Ok.'));
    const asked = t.requests.length;
    // A proposal past its 24 hours must be stored as expired before it can be shown as anything.
    t.world.clock.ms += 25 * 60 * 60 * SEC;
    await locked(async () => {
      for (const [method, path, body] of [
        ['POST', '', {}],
        ['GET', `/${id}`, undefined],
        ['DELETE', `/${id}`, undefined],
        ['POST', `/${id}/messages`, { text: 'hi' }],
      ] as const) {
        const res = await t.request(method, path, body);
        expect(res.status, `${method} ${path}`).toBe(503);
        expect(await res.json()).toMatchObject({ error: { code: 'busy' } });
      }
    });
    expect(t.texts(id)).toHaveLength(2);
    expect(t.requests).toHaveLength(asked);
    expect((await t.read(id)).proposals).toEqual([{ id: 1, state: 'expired' }]);
  });

  it('pass on an error that is no locked database', async () => {
    vi.spyOn(t.store, 'messages').mockImplementation(() => {
      throw new Error('broken');
    });
    vi.spyOn(console, 'error').mockImplementation(() => {});
    expect((await t.request('GET', `/${id}`)).status).toBe(500);
  });

  describe('the stream (D2)', () => {
    const events = (where = id) => t.request('GET', `/${where}/events`);
    /** Reads what has arrived. */
    async function drain(reader: SseReader) {
      for (;;) {
        const got = await reader.next();
        if (got === 'timeout' || got === 'eof') return got;
      }
    }

    it('shows the tools as they go, then the stored message, and closes', async () => {
      const watch = t.watches.create(A, { input: 'Widget' }).watch.id;
      t.world.webAnswers.set('Widget Pro', { delayMs: 5 * SEC, outcome: {} });
      t.steps.push(
        asks([
          ['get_listing', { listing_id: 999 }],
          ['search_products', { query: 'Widget Pro' }],
          [
            'update_watch',
            { watch_id: watch, status: 'pause', target_price: 'keep', target_price_minor: null },
          ],
        ]),
        says('Secret words.'),
      );
      const { run } = await t.post(id, 'look');
      const res = await events();
      expect(res.status).toBe(200);
      expect(res.headers.get('content-type')).toBe('text/event-stream; charset=utf-8');
      expect(res.headers.get('cache-control')).toContain('no-store');
      const reader = new SseReader(res.body);
      await drain(reader);
      await t.world.advance(SEC);
      await drain(reader);
      const refused = {
        ...{ name: 'get_listing', state: 'refused', searchRunId: null, proposalId: null },
      };
      const search = { name: 'search_products', searchRunId: 1, proposalId: null };
      expect(reader.messages().at(-1)).toMatchObject({
        event: 'block',
        data: { answers: run.answers, tools: [refused, { ...search, state: 'running' }] },
      });
      // One that connects now sees the same, whatever id it says it holds.
      const late = new SseReader(
        (
          await t.routes.request(`/chat/conversations/${id}/events`, {
            headers: { 'x-profile': '1', 'last-event-id': '900' },
          })
        ).body,
      );
      await drain(late);
      expect(late.messages()).toHaveLength(1);
      expect(late.messages()[0]?.data).toEqual(reader.messages().at(-1)?.data);

      await t.settle();
      for (const r of [reader, late]) {
        expect(await drain(r)).toBe('eof');
        const [last, end] = r.messages().slice(-2);
        expect(AnswerProgress.parse(last?.data).tools).toEqual([
          refused,
          { ...search, state: 'done' },
          { name: 'update_watch', state: 'done', searchRunId: null, proposalId: 1 },
        ]);
        const reply = lastReply(await t.read(id));
        expect(end).toMatchObject({ event: 'end' });
        expect(AnswerEnd.parse(end?.data)).toEqual({ messageId: reply.id });
        // Each message is whole and comes once; ids only rise; no word of the model's is in any.
        const seqs = r.messages().map((m) => m.id);
        expect(seqs).toEqual([...new Set(seqs)].sort((a, b) => a - b));
        expect(JSON.stringify(r.messages())).not.toMatch(/Secret|Widget|999/);
      }
      expect((await events()).status).toBe(204);
    });

    it('is 204 with nothing in progress there, and a client that leaves cancels nothing', async () => {
      expect((await events()).status).toBe(204);
      t.steps.push(t.hangs);
      await t.post(id, 'hi');
      expect((await events(await t.open())).status).toBe(204);
      const reader = new SseReader((await events()).body);
      await drain(reader);
      await reader.cancel();
      expect((await t.read(id)).run).not.toBeNull();
      await t.request('POST', `/${id}/cancel`, {});
      await t.settle();
    });

    it('ends with no message when the conversation was deleted', async () => {
      t.steps.push(t.hangs);
      await t.post(id, 'hi');
      const reader = new SseReader((await events()).body);
      await drain(reader);
      await t.request('DELETE', `/${id}`);
      await t.settle();
      await drain(reader);
      expect(reader.messages().at(-1)).toMatchObject({ event: 'end', data: { messageId: null } });
    });

    it('is at most 16 a profile, a HEAD takes none, and one that closes gives its place', async () => {
      t.steps.push(t.hangs);
      await t.post(id, 'hi');
      for (let i = 0; i < 20; i++) {
        expect((await t.request('HEAD', `/${id}/events`)).status).toBe(200);
      }
      const open: SseReader[] = [];
      for (let i = 0; i < CHAT_STREAMS_PER_PROFILE; i++) {
        const res = await events();
        expect(res.status).toBe(200);
        open.push(new SseReader(res.body));
      }
      const res = await events();
      expect(res.status).toBe(429);
      expect(await res.json()).toMatchObject({ error: { code: 'too_many_streams' } });
      await open[0]?.cancel();
      expect((await events()).status).toBe(200);
      expect((await events()).status).toBe(429);
      await t.request('POST', `/${id}/cancel`, {});
      await t.settle();
    });

    it('closes at a shutdown that could not wait for the run', async () => {
      t.steps.push(t.hangs);
      await t.post(id, 'hi');
      const reader = new SseReader((await events()).body);
      await drain(reader);
      await locked(async () => {
        const stopping = t.runs.stop();
        await t.world.advance(3 * SEC);
        await stopping;
        expect(await drain(reader)).toBe('eof');
        expect(reader.comments().at(-1)).toContain('the server is stopping');
      });
      await t.settle();
    });
  });

  describe('a reply’s placeholders, filled when it is read (D1)', () => {
    const store = (text: string) => {
      t.store.appendUser(A, id, 'hi');
      t.store.appendAssistant(A, id, { text, runId: null, refs: NO_REFS });
    };
    const segments = async () => lastReply(await t.read(id)).segments;

    it('a listing, its store and its price, from the newest search that read it', async () => {
      const listing = await t.found({ sticker: 9_500 });
      store(`{listing:${listing}} {store:${listing}} {price:${listing}}`);
      const [name, , host, , price] = await segments();
      expect(name).toEqual({
        ...{ kind: 'listing', listingId: listing, title: 'Widget Pro', host: 'shop.example.ca' },
      });
      expect(host).toEqual({ kind: 'store', listingId: listing, host: 'shop.example.ca' });
      expect(price).toMatchObject({ price: { amountMinor: 9_500, currency: 'CAD' } });
      const before = price?.kind === 'price' ? (price.readAt ?? '') : '';
      await t.world.advance(60 * SEC);
      await t.found({ sticker: 9_000 });
      // The words are as stored; the price is the last read, and says when that was.
      const now = (await segments())[4];
      expect(now).toMatchObject({ price: { amountMinor: 9_000 } });
      expect(now?.kind === 'price' && (now.readAt ?? '') > before).toBe(true);
      expect(t.texts(id).at(-1)).toContain('{price:');
    });

    it('a price in no known currency is no price', async () => {
      const listing = await t.found(NO_CURRENCY);
      store(`{price:${listing}}`);
      expect(await segments()).toEqual([
        { kind: 'price', listingId: listing, price: null, readAt: null },
      ]);
    });

    it('a watched listing’s price is the newer of its watch’s and a search’s', async () => {
      const listing = await t.found({ sticker: 9_500 });
      t.watches.create(A, { input: urlOf('shop') });
      await t.watches.runLookup(1);
      const readAt = (offset: number) => new Date(t.world.clock.ms + offset).toISOString();
      const read = (offset: number, amountMinor: number) => ({
        ...{ effective: { amountMinor, currency: 'CAD' }, sticker: null, observationId: 1 },
        observedAt: readAt(offset),
      });
      const get = t.watches.get.bind(t.watches);
      let price: unknown = null;
      vi.spyOn(t.watches, 'get').mockImplementation((profileId, watchId) => {
        const detail = get(profileId, watchId);
        const listings = detail.listings.map((l) => ({ ...l, price }) as typeof l);
        return { ...detail, listings };
      });
      store(`{price:${listing}}`);
      expect(await segments()).toMatchObject([{ price: { amountMinor: 9_500 } }]);
      price = read(60 * SEC, 8_000);
      expect(await segments()).toEqual([
        {
          ...{ kind: 'price', listingId: listing, readAt: readAt(60 * SEC) },
          price: { amountMinor: 8_000, currency: 'CAD' },
        },
      ]);
      price = read(-60 * 60 * SEC, 8_000);
      expect(await segments()).toMatchObject([{ price: { amountMinor: 9_500 } }]);
    });

    it('a search with no headline says why, and one with no result says that', async () => {
      const search = (profileId = A) => {
        const started = t.search.start({ input: 'Nothing', profileId, origin: 'chat' });
        if (!started.ok) throw new Error(started.code);
        return started.searchRunId;
      };
      const empty = search();
      store(`{headline:${empty}}`);
      const none = { kind: 'headline', searchId: empty, offer: null };
      expect(await segments()).toEqual([{ ...none, noneBecause: 'no_result' }]);
      await t.world.finish(empty);
      expect(await segments()).toEqual([{ ...none, noneBecause: 'no_listings' }]);
      const theirs = search(B);
      await t.world.finish(theirs);
      store(`{headline:${theirs}}`);
      expect(await segments()).toEqual([{ kind: 'missing', of: 'headline', id: theirs }]);
    });

    it('a watch by its name or its listing, a proposal by its state', async () => {
      const named = t.watches.create(A, { input: 'Widget Max' }).watch.id;
      await t.found();
      const linked = t.watches.create(A, { input: urlOf('shop') }).watch.id;
      const unread = t.watches.create(A, { input: urlOf('w') }).watch.id;
      for (const watch of [linked, unread]) await t.watches.runLookup(watch);
      const proposal = t.store.proposalsFor({ profileId: A, conversationId: id, runId: null });
      const target = { targetPrice: null, listingId: 1, profileId: A };
      const proposed = proposal.add({ kind: 'create_watch', ...target });
      store(`{watch:${named}}{watch:${linked}}{watch:${unread}}{proposal:${proposed}}`);
      const listing = t.listing(urlOf('shop')).id;
      const other = t.listing(urlOf('w')).id;
      expect(await segments()).toEqual([
        { kind: 'watch', watchId: named, name: 'Widget Max', status: 'active', listing: null },
        {
          ...{ kind: 'watch', watchId: linked, name: null, status: 'active' },
          listing: { listingId: listing, title: 'Widget Pro', host: 'shop.example.ca' },
        },
        {
          ...{ kind: 'watch', watchId: unread, name: null, status: 'active' },
          listing: { listingId: other, title: null, host: 'w.example.ca' },
        },
        {
          ...{ kind: 'proposal', proposalId: proposed, change: 'create_watch', state: 'pending' },
        },
      ]);
      t.store.dismiss(A, proposed);
      expect((await segments()).at(-1)).toMatchObject({ state: 'dismissed' });
    });

    it('what is not the profile’s, or no longer, is missing: nothing of it is shown', async () => {
      const listing = await t.found({}, { profileId: B });
      const watch = t.watches.create(B, { input: 'Their widget' }).watch.id;
      const elsewhere = await t.open();
      const proposal = t.store
        .proposalsFor({ profileId: A, conversationId: elsewhere, runId: null })
        .add({ kind: 'create_watch', profileId: A, listingId: 1, targetPrice: null });
      const all = [
        ['listing', listing],
        ['store', listing],
        ['price', listing],
        ['watch', watch],
        ['proposal', proposal],
      ] as const;
      store(all.map(([kind, n]) => `{${kind}:${n}}`).join(''));
      expect(await segments()).toEqual(all.map(([of, n]) => ({ kind: 'missing', of, id: n })));
    });

    it('an error of the watch service’s own is not read as a missing watch', async () => {
      vi.spyOn(t.watches, 'get').mockImplementation(() => {
        throw new Error('broken');
      });
      vi.spyOn(console, 'error').mockImplementation(() => {});
      store('{watch:1}');
      expect((await t.request('GET', `/${id}`)).status).toBe(500);
    });

    it('reads each thing once, however often the replies name it', async () => {
      const listing = await t.found();
      store(`{listing:${listing}}`.repeat(30));
      store(`{listing:${listing}}`.repeat(30));
      const reads = vi.spyOn(t.search, 'get');
      const lookups = vi.spyOn(t.db.orm, 'select');
      await t.read(id);
      expect(reads).not.toHaveBeenCalled();
      expect(lookups.mock.calls.length).toBeLessThan(15);
    });
  });
});
