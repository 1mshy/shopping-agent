// The review's two attacks, through the real run loop with a scripted model: one reply holding many
// calls (R8, R9). And every tool with a database that cannot write and no fetch.
import { runAgent } from '@agentic-dasher/agent';
import { schema } from '@agentic-dasher/db';
import { toolCall } from '@agentic-dasher/llm';
import { FakeAdapter, fakeReply } from '@agentic-dasher/llm/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MAX_PROPOSALS } from '../../src/chat/proposals.ts';
import { type ChatServices, newRunCounts } from '../../src/chat/scope.ts';
import { storedReads } from '../../src/chat/stored.ts';
import { createWatchService } from '../../src/watches/index.ts';
import { agentOptions, endpointFor } from '../runs/harness.ts';
import { SEC } from '../search/harness.ts';
import { A, Chat, readOnlyHandle, urlOf } from './harness.ts';

let chat: Chat;
beforeEach(() => {
  chat = new Chat();
});
afterEach(() => {
  vi.unstubAllGlobals();
  chat.dispose();
});

/** One run whose model makes all `calls` in its first reply, then answers. */
async function run(calls: readonly [name: string, args: object][], userMessages = ['hi']) {
  const fake = new FakeAdapter([
    { reply: fakeReply(calls.map(([n, a], i) => toolCall(`c${i}`, n, JSON.stringify(a)))) },
    { reply: fakeReply('done') },
  ]);
  const tools = [...chat.tools({ userMessages }).values()];
  let over = false;
  const running = runAgent(agentOptions(endpointFor(fake), { tools })).finally(() => {
    over = true;
  });
  // The loop's clock is real; the searches run on fake time.
  while (!over) await chat.world.advance(250);
  const result = await running;
  return result.toolCalls.map((c) => ({ ...c, json: JSON.parse(c.content) }));
}

describe('one reply with many calls', () => {
  it('40 × update_watch: five proposals, 35 refusals, every watch row unchanged', async () => {
    const ids = Array.from(
      { length: 40 },
      (_, i) =>
        chat.watches.create(A, {
          input: `Widget ${i}`,
          targetPrice: { amountMinor: 5_000, currency: 'CAD' },
        }).watch.id,
    );
    const before = JSON.stringify(chat.watchRows());
    const args = { status: 'pause', target_price: 'clear' };
    const answers = await run(ids.map((watch_id) => ['update_watch', { watch_id, ...args }]));
    expect(answers.map((a) => (a.isError ? a.json.code : a.json.status))).toEqual([
      ...Array(MAX_PROPOSALS).fill('awaiting_confirmation'),
      ...Array(35).fill('proposal_limit'),
    ]);
    expect(answers.at(-1)?.json.hint).not.toMatch(/\d/);
    expect(chat.proposals.all).toEqual(
      ids.slice(0, MAX_PROPOSALS).map((watchId) => ({
        kind: 'update_watch',
        profileId: A,
        watchId,
        paused: true,
        targetPrice: { change: 'clear' },
        before: {
          paused: false,
          targetPrice: { amountMinor: 5_000, currency: 'CAD' },
          dropBasisPoints: null,
          restock: false,
          // Names whose lookup has not run: they follow no listing yet.
          listingIds: [],
        },
      })),
    );
    expect(JSON.stringify(chat.watchRows())).toBe(before);
  });

  it('10 × search_products: three searches, one after another, seven refusals', async () => {
    let live = 0;
    let most = 0;
    const start = chat.search.start.bind(chat.search);
    vi.spyOn(chat.search, 'start').mockImplementation((request) => {
      const started = start(request);
      if (started.ok) {
        live += 1;
        most = Math.max(most, live);
        void chat.search.settled(started.searchRunId).then(() => {
          live -= 1;
        });
      }
      return started;
    });
    const queries = Array.from({ length: 10 }, (_, i) => `Widget ${i}`);
    for (const q of queries) chat.world.webAnswers.set(q, { delayMs: 3 * SEC, outcome: {} });
    const answers = await run(queries.map((query) => ['search_products', { query }]));
    expect(answers.map((a) => (a.isError ? a.json.code : a.json.status))).toEqual([
      ...Array(3).fill('completed'),
      ...Array(7).fill('search_limit'),
    ]);
    expect(most).toBe(1);
    const rows = chat.db.orm.select().from(schema.searchRun).all();
    expect(rows.map((r) => r.input)).toEqual(queries.slice(0, 3));
    for (const [i, row] of rows.entries()) {
      if (i > 0) expect(String(row.createdAt) >= String(rows[i - 1]?.endedAt)).toBe(true);
    }
  });
});

describe('the tools with a database that only reads, and no fetch', () => {
  it('answer on their success paths and their refusals, writing nothing', async () => {
    const id = await chat.found();
    const finished = chat.search.get(1);
    const watch = chat.watches.create(A, { input: urlOf('w') }).watch.id;
    await chat.watches.runLookup(watch);
    const watched = chat.listing(urlOf('w')).id;
    const archived = chat.watches.create(A, { input: 'gone' }).watch.id;
    chat.watches.archive(A, archived);

    const { db, writes } = readOnlyHandle(chat.world.tmp.file);
    const asked = vi.fn(() => {
      throw new Error('no fetch here');
    });
    vi.stubGlobal('fetch', asked);
    const services: Partial<ChatServices> = {
      stored: storedReads(db),
      watches: createWatchService({
        db,
        now: chat.world.clock.now,
        market: () => chat.market,
        discover: asked,
        onListingsDue: asked,
      }),
      // The search service writes by design (S§2.9), so it is a fake that has ended.
      search: {
        start: () => ({ ok: true, searchRunId: 1, status: 'running' }),
        settled: async () => {},
        cancel: () => ({ ok: false, status: null }),
        get: () => finished,
      },
    };
    const keep = { target_price: 'keep' };
    const cases: [name: string, args: Record<string, unknown>, code: string | null][] = [
      ['search_products', { query: 'Widget Pro' }, null],
      ['search_products', { query: 'site:evil.example' }, 'query_not_plain'],
      ['get_listing', { listing_id: id }, null],
      ['get_listing', { listing_id: watched }, null],
      ['get_listing', { listing_id: 999 }, 'not_found'],
      ['list_watches', {}, null],
      ['create_watch', { listing_id: id, target_price: 'ask' }, null],
      ['create_watch', { listing_id: watched, target_price: 'none' }, null],
      ['create_watch', { listing_id: id, target_price_minor: 1 }, 'invalid_arguments'],
      ['create_watch', { listing_id: 999, target_price: 'none' }, 'not_found'],
      ['update_watch', { watch_id: watch, status: 'pause', ...keep }, null],
      ['update_watch', { watch_id: watch, status: 'keep', target_price: 'ask' }, 'no_currency_yet'],
      ['update_watch', { watch_id: archived, status: 'pause', ...keep }, 'archived'],
      ['update_watch', { watch_id: 999, status: 'pause', ...keep }, 'not_found'],
      ['dig_deeper', { search_id: 1 }, 'not_available'],
      ['dig_deeper', { search_id: 999 }, 'not_found'],
      ['suggest_profile_note', { note: 'Likes matte.' }, 'not_available'],
    ];
    try {
      const userMessages = ['under 900'];
      for (const [name, args, code] of cases) {
        const { json, isError } = await chat.call(name, args, { services, userMessages });
        expect(isError ? json.code : null, `${name} ${JSON.stringify(args)}`).toBe(code);
      }
      const counts = { ...newRunCounts(), proposals: MAX_PROPOSALS };
      const over = await chat.call(
        'update_watch',
        { watch_id: watch, status: 'pause', ...keep },
        { services, counts },
      );
      expect(over.json.code).toBe('proposal_limit');
      expect(writes).toEqual([]);
      expect(asked).not.toHaveBeenCalled();
      expect(chat.errors).toEqual([]);
      // The handle does refuse a write.
      expect(() => db.orm.delete(schema.watch).run()).toThrow();
      expect(writes).toHaveLength(1);
    } finally {
      db.close();
    }
  });
});
