// P2-8d: what a later turn is given of the tools an earlier answer called: each read tool's call and
// result again, short, built by code from the run's record, with no price in it, and no time but the one
// at which a listing's stock was read.
import { schema } from '@agentic-dasher/db';
import type { Message, UserMessage } from '@agentic-dasher/llm';
import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  CARRIED_MAX_BYTES,
  CARRIED_MORE_BYTES,
  CARRIED_RESULT_MAX_BYTES,
  CARRIED_ROWS,
} from '../../src/chat/carried-fit.ts';
import { createChatRoutes } from '../../src/chat/routes.ts';
import { SENTENCES } from '../../src/chat/sentences.ts';
import type { StoredMessage } from '../../src/chat/store.ts';
import {
  TRANSCRIPT_MAX_BYTES,
  TRANSCRIPT_MESSAGES,
  transcriptOf,
} from '../../src/chat/transcript.ts';
import { PAYLOAD_RETENTION_MS, trimPayloads } from '../../src/runs/trim.ts';
import { A, NO_CURRENCY, urlOf } from './harness.ts';
import { asks, type Call, PRICES, says, Talk, wordsOf } from './run-harness.ts';

const search = (query: string): Call => ['search_products', { query }];
const NOTE =
  'what a tool gave you before the reply below. Prices are left out: name one by id. A headline or _then field may have changed, _was has: call list_watches; only a search reads a page.';
const CUT = 'there are more: do not call these all';
/** A figure a watch had: that there was one, and not which. */
const LEFT = 'set, left out here';
const AMOUNT = 'in CAD, amount left out here';

let t: Talk;
let id: number;
beforeEach(async () => {
  t = new Talk();
  id = await t.open();
});
afterEach(() => t.dispose());

/** Scripts what a search of `query` finds: a page a shop, each with this title and price. */
function shelf(query: string, shops: readonly string[], title = query, sticker = 12_345): void {
  const pages = shops.map((s) => [urlOf(s), { read: { title, sticker } }] as const);
  t.script(query, Object.fromEntries(pages));
}
const messagesOf = (request: number) => t.requests[request]?.messages ?? [];
const roles = (request: number) => messagesOf(request).map((m) => m.role);
/** The carried calls of a request, each with its arguments and its result. */
const carried = (request: number) => {
  const messages = messagesOf(request);
  return messages.flatMap((m, i) => {
    const call = m.role === 'assistant' ? m.content[0] : undefined;
    if (call?.type !== 'tool_call' || !call.id.startsWith('kept_')) return [];
    const result = messages[i + 1];
    if (result?.role !== 'tool_result') throw new Error('a carried call with no result');
    expect([result.callId, result.name, result.isError]).toEqual([call.id, call.name, false]);
    // Some servers refuse a call whose argument text is empty, as the model may have sent it.
    expect(call.rawArguments).toBe(JSON.stringify(call.arguments));
    return [{ name: call.name, args: call.arguments, result: JSON.parse(result.content) }];
  });
};
/** What can change without the chat, under a name that does not say it is of then. */
const undated = (request: number) =>
  carried(request).flatMap(({ result: { status: _, ...rest } }) =>
    keysOf(rest).filter((k) =>
      /^(?:status|condition|availability|page_gone|restock_alert|tracked_listings|price|target_price|drop_basis_points)$/.test(
        k,
      ),
    ),
  );
/** Every key of a value, at any depth. */
const keysOf = (value: unknown): string[] =>
  typeof value !== 'object' || value === null
    ? []
    : Object.entries(value).flatMap(([k, v]) => [
        ...(Array.isArray(value) ? [] : [k]),
        ...keysOf(v),
      ]);

/** A watch at the listing's address with a target price and a price the sweep has read. */
async function priced(listing: number): Promise<number> {
  const { id: watch } = t.watches.create(A, { input: urlOf('shop') }).watch;
  await t.watches.runLookup(watch);
  t.watches.update(A, watch, { targetPrice: { amountMinor: 43_210, currency: 'CAD' } });
  t.swept(listing, { effective: 87_654 });
  return watch;
}

describe('a later turn is given the calls of the earlier ones', () => {
  it('a search: its ids, what it checked and what it made of each listing', async () => {
    shelf('Acme ZX100', ['shop', 'mart']);
    await t.ask(id, 'an Acme ZX100?', asks([search('Acme ZX100')]), says('Here: {headline:1}.'));
    await t.ask(id, 'and where?', says('There.'));
    const [first] = t.results(1);
    expect(roles(2)).toEqual(['user', 'assistant', 'tool_result', 'assistant', 'user']);
    expect(carried(2)).toEqual([
      {
        name: 'search_products',
        args: { query: 'Acme ZX100' },
        result: {
          ...{ search_id: 1, status: 'completed', partial: false, coverage: first.coverage },
          // Without it the model took back that a match was by rules only (live, P2-8d).
          identity_checked_by_rules_only: first.identity_checked_by_rules_only,
          headline: { listing_id: first.headline.listing_id, qualified_stores: 2 },
          listings: first.exact.rows.map((r: Record<string, unknown>) => ({
            ...{ listing_id: r.listing_id, store: r.store, title: r.title },
            ...{ cond_then: r.condition, availability_then: 'in' },
            ...{ trust: r.trust, match: 'exact', match_decided_by: r.match_decided_by },
            ...{ section: r.section },
          })),
          // Nothing was cut, and so nothing says it was.
          ...{ left_out: 0, asked_for: first.asked_for, counts: first.counts },
          what_this_is: NOTE,
        },
      },
    ]);
    // The note comes first, before what it is said of.
    expect(Object.keys(carried(2)[0]?.result)[0]).toBe('what_this_is');
    expect(first.exact.rows.map((r: Record<string, unknown>) => r.availability)).toEqual([
      ...['in', 'in'],
    ]);
    expect(first.exact.rows).toHaveLength(2);
    expect(typeof first.identity_checked_by_rules_only).toBe('boolean');
    // Two fields that held nothing are not carried; what stands holds no word on the answer.
    expect(first.exact.rows[0]).toMatchObject({ title_condition: null, set_apart_because: null });
    expect(NOTE).not.toMatch(/right|correct|true|your answer/);
    // The answer stands after its calls, its placeholders unfilled.
    expect(messagesOf(2)[3]).toEqual({
      ...{ role: 'assistant', content: [{ type: 'text', text: 'Here: {headline:1}.' }] },
    });
  });

  it('of a listing why it was set apart, and a condition that is not known as not known', async () => {
    shelf('Acme ZX100', ['shop']);
    await t.ask(id, 'an Acme ZX100?', asks([search('Acme ZX100')]), says('That.'));
    const [first] = t.results(1);
    const [found] = first.exact.rows;
    const why = { title_condition: 'for_parts', set_apart_because: 'outlier' };
    const rows = [
      { ...found, condition: null },
      { ...found, ...why },
    ];
    const step = schema.runStep;
    const where = eq(step.toolName, 'search_products');
    const row = t.db.orm.select().from(step).where(where).get();
    const content = JSON.stringify({ ...first, exact: { ...first.exact, rows } });
    const payload = { ...(row?.payload as object), content } as never;
    t.db.orm.update(step).set({ payload }).where(where).run();
    await t.ask(id, 'and?', says('Ok.'));
    const { listings } = carried(2)[0]?.result ?? {};
    expect(listings).toMatchObject([{ condition: null }, { ...why, cond_then: 'new' }]);
    expect(listings[0]).not.toHaveProperty('title_condition');
  });

  it('a listing and a watch list; not a change that was proposed, nor a call that was refused', async () => {
    const listing = await t.found({ sticker: 98_765 });
    const watch = await priced(listing);
    const pause: Call = [
      'update_watch',
      { watch_id: watch, status: 'pause', target_price: 'keep' },
    ];
    const calls: Call[] = [
      ['get_listing', { listing_id: listing }],
      ['get_listing', { listing_id: 999 }],
      ['list_watches', {}],
      pause,
    ];
    await t.ask(id, 'what have I got?', asks(calls), says('That.'));
    await t.ask(id, 'and?', says('Ok.'));
    const [own, refused, list, change] = t.results(1);
    expect(refused.code).toBe('not_found');
    expect(change).toMatchObject({ proposal_id: 1, status: 'awaiting_confirmation' });
    const { last_search: found } = own;
    const [held] = list.watches;
    const first = held.first_tracked_listing;
    expect(carried(2)).toEqual([
      {
        name: 'get_listing',
        args: { listing_id: listing },
        result: {
          ...{ listing_id: listing, store: own.store, title: own.title },
          ...{ cond_then: own.condition_when_read, trust: own.trust, page_gone_then: false },
          // Its stock by the newest read of it, and when that was: here the sweep's, for the watch.
          availability_then: 'in',
          availability_read_at: own.watches[0].availability_read_at,
          // What that search read; what each search made of it stands by that search's own words. Its
          // stock was the same, and is said once.
          last_search: { search_id: 1, title_condition: null, trust: found.trust },
          searches: [
            {
              ...{ by_search: 1, looked_for: '<data name="query">"Widget Pro"</data>' },
              ...{ match: 'exact', match_decided_by: 'rules', started_by: 'the person' },
            },
          ],
          watches: [{ watch_id: watch, role: 'tracked', availability_then: 'in' }],
          ...{ watches_left_out: 0, what_this_is: NOTE },
        },
      },
      {
        name: 'list_watches',
        args: {},
        result: {
          watches: [
            {
              ...{ watch_id: watch, status_then: 'active', name: null, restock_alert_then: false },
              ...{
                tracked_listings_then: 1,
                target_price_then: AMOUNT,
                drop_basis_points_then: LEFT,
              },
              first_tracked_listing: {
                ...{ listing_id: listing, store: first.store, title: first.title },
                ...{ cond_then: first.condition, availability_then: 'in' },
                ...{ trust: first.trust, page_gone_then: false, price_then: AMOUNT },
              },
            },
          ],
          ...{ left_out: 0, what_this_is: NOTE },
        },
      },
    ]);
    expect([own.condition_when_read, own.searches]).toEqual([
      'new',
      carried(2)[0]?.result.searches,
    ]);
    expect([held.status, first.availability, own.watches[0].availability_when_read]).toEqual([
      ...['active', 'in', 'in'],
    ]);
    expect(undated(2)).toEqual([]);
    expect([held.target_price, held.drop_basis_points, first.price.amount_minor]).toEqual([
      { amount_minor: 43_210, currency: 'CAD' },
      ...[500, 87_654],
    ]);
  });

  it('a watch with no target and no price read says so, and not that they were left out', async () => {
    // Live, P2-8d: without this the model took back "none has a target price", which was true.
    await t.found(NO_CURRENCY);
    await t.watches.runLookup(t.watches.create(A, { input: urlOf('shop') }).watch.id);
    await t.ask(id, 'what do I watch?', asks([['list_watches', {}]]), says('That.'));
    await t.ask(id, 'and?', says('Ok.'));
    const [held] = t.results(1)[0].watches;
    expect([held.target_price, held.drop_basis_points]).toEqual([null, 500]);
    expect(held.first_tracked_listing.price.amount_minor).toBeNull();
    expect(carried(2)[0]?.result.watches[0]).toMatchObject({
      ...{ target_price_then: null, drop_basis_points_then: LEFT },
      first_tracked_listing: { price_then: null },
    });
  });

  it('with no price, no time but that of a stock, and no page text beyond what was shown', async () => {
    const listing = await t.found({ sticker: 98_765 });
    await priced(listing);
    shelf('Acme ZX100', ['mart', 'depot']);
    const calls: Call[] = [
      search('Acme ZX100'),
      ['get_listing', { listing_id: listing }],
      ['list_watches', {}],
    ];
    await t.ask(id, 'an Acme ZX100?', asks(calls), says('Ok.'));
    // What a page is called today is not what the first turn was told.
    t.db.orm.update(schema.listing).set({ title: 'Renamed since' }).run();
    await t.ask(id, 'and?', says('Ok.'));
    const results = carried(2).map((c) => c.result);
    expect(results).toHaveLength(3);
    // A count of listings in the coverage.
    const said = ['listings_without_verified_price'];
    const figures = keysOf(results).filter(
      (k) => !said.includes(k) && /price|target|minor|currency|_at$|as_of|reference|drop/.test(k),
    );
    expect(new Set(figures)).toEqual(
      new Set([
        'target_price_then',
        'drop_basis_points_then',
        'price_then',
        'availability_read_at',
      ]),
    );
    // The one time: when the stock beside it was read, as the first turn was told.
    const [look] = t.results(1).filter((r) => 'last_search' in r);
    const read = look.watches[0].availability_read_at;
    expect(read).toMatch(/^\d{4}-\d\d-\d\dT/);
    expect(figures.filter((k) => k === 'availability_read_at')).toHaveLength(1);
    // Of those only whether there was one.
    const told = JSON.stringify(results).match(
      /"(?:target_price|drop_basis_points|price)_then":(?:"[^"]*"|[^,}]+)/g,
    );
    expect(told).toHaveLength(figures.length - 1);
    for (const one of told ?? [])
      expect(one).toMatch(/:(?:null|"set, left out here"|"in CAD, amount left out here")$/);
    const text = JSON.stringify(results).replace(`"availability_read_at":"${read}"`, '');
    expect(text).not.toMatch(/12345|98765|43210|87654|"?500\b|\d{4}-\d\d-\d\d|Renamed since/);
    const shown = JSON.stringify(t.results(1));
    // Each was there to leave out.
    for (const figure of [12_345, 98_765, 43_210, 87_654]) expect(shown).toContain(`:${figure}`);
    for (const quoted of text.match(/<data [^>]*>.*?<\/data>/g) ?? []) {
      expect(shown).toContain(quoted);
    }
    expect(text.match(/<data /g)?.length).toBeGreaterThan(5);
  });

  it('also where the answer was refused, so that the next turn still holds what it rests on', async () => {
    shelf('Acme ZX100', ['shop']);
    await t.ask(id, 'an Acme ZX100?', asks([search('Acme ZX100')]), says('Found.'));
    const look = asks([['get_listing', { listing_id: 1 }]]);
    const refused = await t.ask(id, 'more?', look, says('It is 9.'), says('It is 9.'));
    expect(wordsOf(refused)).toBe(SENTENCES.figures);
    t.requests.length = 0;
    const view = await t.ask(id, 'and now?', says('{listing:1}, of {asked:1}, at {shops:1}.'));
    expect(carried(0).map((c) => c.name)).toEqual(['search_products', 'get_listing']);
    expect(roles(0)).toEqual([
      ...['user', 'assistant', 'tool_result', 'assistant'],
      ...['user', 'assistant', 'tool_result', 'assistant', 'user'],
    ]);
    // And its ids may be named, though no earlier answer named one.
    expect(wordsOf(view)).toBe('<listing>, of <asked>, at <count>.');
  });

  /** All that a request holds of earlier turns, but for the prompt's own part and the last message. */
  const earlier = (request: number) => JSON.stringify(messagesOf(request).slice(0, -1));

  it('a watch as of then, never as it is now: one paused on screen between two turns', async () => {
    const listing = await t.found({ sticker: 98_765 });
    const watch = await priced(listing);
    const list = asks([['list_watches', {}]]);
    await t.ask(id, 'what do I watch?', list, says('You watch {watch:1}.'));
    expect(t.results(1)[0].watches[0].status).toBe('active');
    t.watches.update(A, watch, { paused: true });
    await t.world.advance(9 * 24 * 3_600_000);
    await t.ask(id, 'which of them is active?', list, says('None: {watch:1} is paused.'));
    // What the first answer was given is there, named as of then, and nowhere else.
    expect(carried(2)[0]?.result).toMatchObject({
      ...{ what_this_is: NOTE, watches: [{ watch_id: watch, status_then: 'active' }] },
    });
    expect(undated(2)).toEqual([]);
    expect(earlier(2).split('\\"status_then\\":\\"active\\"').join('')).not.toMatch(
      /active|paused/,
    );
    expect(JSON.stringify(t.requests[2]?.system)).toContain(
      'Watches now: list_watches. Only a search reads pages.',
    );
    // Asked again the tool says what is so, and the turn after that is given both as of then.
    expect(t.results(3)[0].watches[0].status).toBe('paused');
    await t.ask(id, 'and?', says('Ok.'));
    expect(carried(4).map((c) => c.result.watches[0].status_then)).toEqual(['active', 'paused']);
    expect(undated(4)).toEqual([]);
  });

  it('nothing that says a watch is still active after the person confirmed its pause', async () => {
    const watch = await priced(await t.found());
    const pause: Call = [
      'update_watch',
      { watch_id: watch, status: 'pause', target_price: 'keep' },
    ];
    await t.ask(id, 'pause it', asks([['list_watches', {}]]), asks([pause]), says('Confirm it.'));
    const door = createChatRoutes({
      ...{ db: t.db, chat: t.store, watches: t.watches, timers: t.world.timers },
      ...{ monotonic: t.world.clock.now, profileId: () => A, onError: () => {} },
    });
    const confirmed = await door.request('/chat/proposals/1/confirm', {
      ...{ method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' },
    });
    expect(await confirmed.json()).toMatchObject({ result: 'applied' });
    expect(t.watches.get(A, watch).watch.status).toBe('paused');
    t.requests.length = 0;
    await t.ask(id, 'Is it paused now?', says('Let me look.'));
    expect(carried(0).map((c) => c.name)).toEqual(['list_watches']);
    expect(carried(0)[0]?.result.watches[0].status_then).toBe('active');
    expect(undated(0)).toEqual([]);
    const rest = earlier(0).split('\\"status_then\\":\\"active\\"').join('');
    expect(rest).not.toMatch(/active|awaiting|pending|proposal/);
  });

  it('the stock a listing had, as of then only', async () => {
    shelf('Acme ZX100', ['shop']);
    await t.ask(
      ...([id, 'an Acme ZX100?'] as const),
      ...[asks([search('Acme ZX100')]), asks([['get_listing', { listing_id: 1 }]]), says('There.')],
    );
    const stock = /"availability(?:_when_read)?":"(?:in|out|unknown)"/;
    for (const result of t.results(2)) expect(JSON.stringify(result)).toMatch(stock);
    await t.ask(id, 'is it still in stock?', says('Ok.'));
    const results = carried(3).map((c) => JSON.stringify(c.result));
    expect(results).toHaveLength(2);
    for (const one of results) {
      expect(one).toContain('"availability_then":"in"');
      expect(one).not.toMatch(stock);
    }
  });

  it('a listing as older builds stored it, as they gave it, but for the name of its condition', async () => {
    const listing = await t.found({ sticker: 98_765 });
    await priced(listing);
    await t.ask(id, 'that one?', asks([['get_listing', { listing_id: listing }]]), says('That.'));
    await t.ask(id, 'and?', says('Ok.'));
    const now = carried(2)[0]?.result;
    expect(now).toMatchObject({
      ...{ page_gone_then: false, availability_then: 'in', last_search: { search_id: 1 } },
      watches: [{ availability_then: 'in' }],
    });
    // What the builds before this one stored of the same call, which is kept for 14 days.
    const step = schema.runStep;
    const where = eq(step.toolName, 'get_listing');
    const payload = t.db.orm.select().from(step).where(where).get()?.payload as { content: string };
    const { store, title, trust, watches, last_search: read } = JSON.parse(payload.content);
    const its = { listing_id: listing, store, title };
    const f2 = {
      ...{ no_page_was_read: 'This call read no page.', ...its, condition: 'new', trust },
      ...{ currency: 'CAD', page_confirmed_gone: false },
      last_search: {
        ...{ search_id: 1, group: 'exact', ...its, price: read.price, condition: 'new' },
        ...{ title_condition: null, trust, match: 'exact', match_decided_by: 'rules' },
        ...{ section: 'ranked', set_apart_because: null, price_read_at: read.price_read_at },
        ...{ availability_when_read: 'in', availability_read_at: read.availability_read_at },
      },
      ...{ watches, watches_left_out: 0 },
    };
    const before = JSON.stringify({ as_of: '2026-12-01T00:00:00.000Z', ...f2 })
      .replaceAll('availability_when_read', 'availability')
      .replaceAll('page_confirmed_gone', 'page_gone');
    expect(before).toContain('"page_gone":false');
    for (const [i, content] of [JSON.stringify(f2), before].entries()) {
      const values = { payload: { ...payload, content } as never };
      t.db.orm.update(step).set(values).where(where).run();
      await t.ask(id, 'and?', says('Ok.'));
      // What those builds gave of it, but for the name of a condition: the newest search's verdict, and
      // the stock, where they always stood; and who started that search, which its own row says.
      const sent = messagesOf(3 + i).flatMap((m) => (m.role === 'tool_result' ? [m.content] : []));
      expect(sent).toEqual([
        JSON.stringify({
          ...{ what_this_is: NOTE, ...its, cond_then: 'new', trust, page_gone_then: false },
          last_search: {
            ...{ search_id: 1, group: 'exact', cond_then: 'new', title_condition: null },
            ...{ availability_then: 'in', trust, match: 'exact', match_decided_by: 'rules' },
            ...{ section: 'ranked', set_apart_because: null, started_by: 'the person' },
          },
          watches: [{ watch_id: watches[0].watch_id, role: 'tracked', availability_then: 'in' }],
          watches_left_out: 0,
        }),
      ]);
    }
  });

  it('a search that was cut: what it had, and that it is partial', async () => {
    t.world.webAnswers.set('Acme ZX100', { hang: true, outcome: {} });
    await t.ask(id, 'an Acme ZX100?', asks([search('Acme ZX100')]), says('Cut short.'));
    await t.ask(id, 'and?', says('Ok.'));
    expect(carried(2)[0]?.result).toMatchObject({ search_id: 1, partial: true });
  });

  it('nothing of a run whose payloads were trimmed after 14 days, and the answer is still made', async () => {
    shelf('Acme ZX100', ['shop']);
    await t.ask(id, 'an Acme ZX100?', asks([search('Acme ZX100')]), says('It is {listing:1}.'));
    const now = () => t.world.clock.ms + PAYLOAD_RETENTION_MS + 60_000;
    expect((await trimPayloads({ db: t.db, now })).trimmedSteps).toBeGreaterThan(0);
    const view = await t.ask(id, 'and?', says('{listing:1}, still.'));
    expect(roles(2)).toEqual(['user', 'assistant', 'user']);
    // What the answer itself named may still be named; the search it does not name may not.
    expect(wordsOf(view)).toBe('<listing>, still.');
    expect(wordsOf(await t.ask(id, 'and?', says('{asked:1}')))).toBe(SENTENCES.figures);
  });

  it('nothing of a step whose stored payload cannot be read', async () => {
    shelf('Acme ZX100', ['shop']);
    const step = schema.runStep;
    for (const payload of [
      { truncated: true, bytes: 9, limit: 1, head: '{"na' },
      { name: 'search_products', arguments: '{"query":', content: '{}', isError: false },
      { name: 'search_products', arguments: '{"query":"x"}', content: '{"se', isError: false },
      { name: 'search_products', arguments: '[]', content: '7', isError: false },
      'text',
    ]) {
      const talk = await t.open();
      const from = t.requests.length;
      await t.ask(talk, 'an Acme ZX100?', asks([search('Acme ZX100')]), says('Ok.'));
      t.db.orm
        .update(step)
        .set({ payload: payload as never })
        .run();
      expect(wordsOf(await t.ask(talk, 'and?', says('Fine.')))).toBe('Fine.');
      expect(roles(from + 2)).toEqual(['user', 'assistant', 'user']);
    }
  });
});

describe('code says beside the new message that a watch has changed since it was listed', () => {
  const CHANGED =
    'Note from code: a watch has changed since list_watches was last called here. What was said of the watches before may no longer hold.';
  const list = asks([['list_watches', {}]]);
  /** The texts of the newest message of the last run's first request. */
  const newest = (request: number) => {
    const last = messagesOf(request).at(-1);
    if (last?.role !== 'user') throw new Error('the newest message is not the person\u2019s');
    return last.content.map((p) => (p.type === 'text' ? p.text : p.type));
  };
  const asked = async (text: string) => {
    t.requests.length = 0;
    await t.ask(id, text, says('Ok.'));
    return newest(0);
  };
  const watched = (n: number) =>
    Array.from(
      { length: n },
      (_, i) => t.watches.create(A, { input: urlOf(`shop-${i}`) }).watch.id,
    );

  it('once it was paused, until the list is read again, and again when it is resumed', async () => {
    const [watch = 0] = watched(2);
    await t.ask(id, 'what do I watch?', list, says('Those.'));
    expect(newest(0)).toHaveLength(2);
    expect(newest(0).join()).not.toContain(CHANGED);
    expect(await asked('and?')).toEqual(['and?']);
    t.watches.update(A, watch, { paused: true });
    expect(await asked('Which is paused?')).toEqual([CHANGED, 'Which is paused?']);
    expect(await asked('Sure?')).toEqual([CHANGED, 'Sure?']);
    await t.ask(id, 'look again', list, says('That one.'));
    expect(await asked('and?')).toEqual(['and?']);
    // What the person wrote is stored without it, and a later turn is not given an old one.
    expect(t.store.userMessagesOf(A, id)).toContain('Sure?');
    expect(JSON.stringify(t.requests[0]?.messages)).not.toContain(CHANGED);
    t.watches.update(A, watch, { paused: false });
    expect(await asked('Is it still paused?')).toEqual([CHANGED, 'Is it still paused?']);
  });

  it.each<[string, (watch: number) => unknown]>([
    ['another drop rule', (watch) => t.watches.update(A, watch, { dropBasisPoints: 900 })],
    ['a restock alert', (watch) => t.watches.update(A, watch, { restock: true })],
    ['a new watch', () => t.watches.create(A, { input: urlOf('new') })],
    ['a deleted watch', (watch) => t.watches.archive(A, watch)],
  ])('for %s', async (_, change) => {
    const [watch = 0] = watched(2);
    await t.ask(id, 'what do I watch?', list, says('Those.'));
    change(watch);
    expect(await asked('and?')).toEqual([CHANGED, 'and?']);
  });

  it('for a target price, and for one of another amount', async () => {
    const watch = await priced(await t.found());
    await t.ask(id, 'what do I watch?', list, says('That.'));
    expect(await asked('and?')).toEqual(['and?']);
    t.watches.update(A, watch, { targetPrice: { amountMinor: 43_211, currency: 'CAD' } });
    expect(await asked('and?')).toEqual([CHANGED, 'and?']);
  });

  it('not for a price the sweep read, nor for watches the list had left out', async () => {
    const listing = await t.found();
    await priced(listing);
    watched(26);
    await t.ask(id, 'what do I watch?', list, says('Those.'));
    expect(t.results(1)[0].left_out).toBe(2);
    t.swept(listing, { effective: 11_111 });
    expect(await asked('and?')).toEqual(['and?']);
  });

  it('once, beside the newest message only, and also after another tool was asked since', async () => {
    const listing = await t.found();
    const watch = await priced(listing);
    await t.ask(id, 'what do I watch?', list, says('That.'));
    const look = asks([['get_listing', { listing_id: listing }]]);
    await t.ask(id, 'and that listing?', look, says('That one.'));
    // The search that found it may be named by now, and no record says its first offer (untold.ts).
    // The listing's record names the search that found it, and none says at which shop its first offer is.
    const untold = expect.stringMatching(/^Note from code: these ids stand above.*"search_id":1,/);
    expect(await asked('and?')).toEqual([untold, 'and?']);
    t.watches.update(A, watch, { paused: true });
    await t.ask(id, 'and that listing?', look, says('That one.'));
    expect(await asked('and?')).toEqual([CHANGED, untold, 'and?']);
    expect(JSON.stringify(t.requests[0]?.messages).split(CHANGED)).toHaveLength(2);
  });

  it('by the newest list that was read, not by a call for one that failed', async () => {
    watched(1);
    await t.ask(id, 'what do I watch?', list, says('That.'));
    await t.ask(id, 'again', list, says('Sorry.'));
    const step = schema.runStep;
    const last = t.db.orm.select().from(step).where(eq(step.toolName, 'list_watches')).all().at(-1);
    const failed = {
      ...(last?.payload as object),
      content: '{"code":"tool_failed"}',
      isError: true,
    };
    t.db.orm
      .update(step)
      .set({ payload: failed as never })
      .where(eq(step.id, last?.id ?? 0))
      .run();
    expect(await asked('and?')).toEqual(['and?']);
  });

  it('also when the list was read before the newest 20 messages, whose words may repeat it', async () => {
    const [watch = 0] = watched(1);
    await t.ask(id, 'what do I watch?', list, says('That is {watch:1}.'));
    for (let i = 0; i < 9; i++) await t.ask(id, 'and?', says('Ok.'));
    t.watches.update(A, watch, { paused: true });
    // The answer to it is the twentieth from the end, and after one more turn it is not.
    expect(await asked('and?')).toEqual([CHANGED, 'and?']);
    await t.ask(id, 'so?', says('{watch:1} is paused.'));
    t.watches.update(A, watch, { restock: true });
    expect(await asked('and?')).toEqual([CHANGED, 'and?']);
    // The list is not carried any more, and what was said after it is.
    expect(carried(0)).toEqual([]);
    expect(JSON.stringify(messagesOf(0))).toContain('{watch:1} is paused.');
  });

  it('not once the payload of that list was trimmed', async () => {
    const [watch = 0] = watched(1);
    await t.ask(id, 'what do I watch?', list, says('That.'));
    const now = () => t.world.clock.ms + PAYLOAD_RETENTION_MS + 60_000;
    expect((await trimPayloads({ db: t.db, now })).trimmedSteps).toBeGreaterThan(0);
    t.watches.update(A, watch, { paused: true });
    expect(await asked('and?')).toEqual(['and?']);
  });

  it('for a deleted watch that the list had left out, which leaves fewer than it counted', async () => {
    const all = watched(27);
    await t.ask(id, 'what do I watch?', list, says('Those.'));
    const [told] = t.results(1);
    const shown = told.watches.map((w: { watch_id: number }) => w.watch_id);
    const [out = 0] = all.filter((w) => !shown.includes(w));
    expect([told.left_out, shown.includes(out)]).toEqual([2, false]);
    t.watches.archive(A, out);
    expect(await asked('and?')).toEqual([CHANGED, 'and?']);
  });

  it('also where the money is short and what the list gave does not go along', async () => {
    const [watch = 0] = watched(8);
    await t.ask(id, 'what do I watch?', list, says('Those.'));
    t.watches.update(A, watch, { paused: true });
    const nanos = 1_150_000_000;
    const dear = { inputNanosPerMTok: nanos, outputNanosPerMTok: 5 * nanos };
    const standard = { ...PRICES.standard, ...dear, cacheWriteNanosPerMTok: 1.25 * nanos };
    t.prices = { ...PRICES, standard };
    expect(await asked('and?')).toEqual([CHANGED, 'and?']);
    expect([carried(0), roles(0)]).toEqual([[], ['user', 'assistant', 'user']]);
  });

  it('not where no list was read, nor in another conversation', async () => {
    const [watch = 0] = watched(1);
    await t.ask(id, 'hello', says('Hello.'));
    t.watches.update(A, watch, { paused: true });
    expect(await asked('and?')).toEqual(['and?']);
    await t.ask(id, 'what do I watch?', list, says('That.'));
    t.watches.update(A, watch, { paused: false });
    id = await t.open();
    await t.ask(id, 'hello', says('Hello.'));
    expect(await asked('and?')).toEqual(['and?']);
  });
});

describe('what is left out: the oldest calls first, a call never without its result', () => {
  const HEAD: UserMessage = { role: 'user', content: [{ type: 'text', text: 'head' }] };
  const user = (n: number, text = `question ${n}`): StoredMessage => ({
    ...{ id: n, seq: n, text, createdAt: '', author: 'user', runId: null, refs: null },
  });
  const reply = (n: number, text = `answer ${n}`): StoredMessage => ({
    ...{ id: n, seq: n, text, createdAt: '', author: 'assistant', runId: n, ending: null },
    ...{ refs: { searchRunIds: [], proposalIds: [] }, pins: null },
  });
  /** One call of `size` bytes and its result. */
  const calls = (n: number, size = 40): Message[] => {
    const callId = `kept_${n}`;
    const part = {
      type: 'tool_call',
      id: callId,
      name: 'list_watches',
      rawArguments: '{}',
    } as const;
    return [
      { role: 'assistant', content: [{ ...part, argumentsParsed: true, arguments: {} }] },
      {
        ...{ role: 'tool_result', callId, name: 'list_watches' },
        content: 'x'.repeat(size),
        isError: false,
      },
    ];
  };
  /** Whether every carried call stands with its result directly before its own answer. */
  const whole = (messages: readonly Message[]) =>
    messages.every((m, i) => {
      if (m.role !== 'tool_result') return true;
      const n = m.callId.slice('kept_'.length);
      const [before, after] = [messages[i - 1], messages[i + 1]];
      return (
        before?.role === 'assistant' &&
        JSON.stringify(before.content).includes(`"${m.callId}"`) &&
        JSON.stringify(after?.content).includes(`answer ${n}`)
      );
    });
  const talk = (turns: number, text?: string) =>
    Array.from({ length: turns }, (_, i) => [user(2 * i + 1), reply(2 * i + 2, text)]).flat();

  it('at 20 stored messages, whatever they carry', () => {
    const messages = [...talk(15), user(31)];
    const all = new Map(messages.map((m) => [m.id, m.author === 'user' ? [] : calls(m.id)]));
    const sent = transcriptOf(messages, HEAD, all);
    const stored = sent.filter((m) => m.role !== 'tool_result').length - 9;
    // Of the newest 20 the first is an answer, which goes with its call.
    expect([stored, sent.filter((m) => m.role === 'tool_result').length]).toEqual([
      TRANSCRIPT_MESSAGES - 1,
      9,
    ]);
    expect(sent[0]?.role).toBe('user');
    expect(whole(sent)).toBe(true);
  });

  it('at 12 KiB of text, which what they carry does not count in', () => {
    const long = `answer ${'a'.repeat(TRANSCRIPT_MAX_BYTES / 4)}`;
    const messages = [...talk(5, long), user(11)];
    const none = transcriptOf(messages, HEAD, new Map());
    const all = new Map(messages.map((m) => [m.id, m.author === 'user' ? [] : calls(m.id)]));
    const sent = transcriptOf(messages, HEAD, all);
    expect(sent.filter((m) => m.role === 'tool_result')).toHaveLength(3);
    expect(sent.length).toBe(none.length + 6);
  });

  it('at 20 KiB of carried calls and results, counted as they are sent, and no word with them', () => {
    const messages = [...talk(6), user(13)];
    const size = JSON.stringify(calls(2, 0)).length;
    // The sixteen of the records and stubs, and the four that are spent after them.
    const quarter = (CARRIED_MAX_BYTES + CARRIED_MORE_BYTES) / 4 - size;
    const of = (bytes: number) =>
      new Map(
        messages.flatMap((m) =>
          m.author === 'user' ? [] : [[m.id, calls(m.id, bytes - (m.id > 9 ? 2 : 0))]],
        ),
      );
    const sent = transcriptOf(messages, HEAD, of(quarter));
    expect(sent.filter((m) => m.role === 'tool_result')).toHaveLength(4);
    expect(whole(sent)).toBe(true);
    const words = (all: readonly Message[]) =>
      all.filter((m) => m.role !== 'tool_result' && !JSON.stringify(m).includes('"tool_call"'));
    expect(words(sent)).toEqual(transcriptOf(messages, HEAD, new Map()));
    const more = transcriptOf(messages, HEAD, of(quarter + 2));
    const ids = more.flatMap((m) => (m.role === 'tool_result' ? [m.callId] : []));
    // The newest three.
    expect(ids).toEqual(['kept_8', 'kept_10', 'kept_12']);
    expect(whole(more)).toBe(true);
    expect(words(more)).toEqual(words(sent));
  });

  it('those of an answer older than one that did not fit, though they are short', () => {
    const messages = [...talk(3), user(7)];
    const all = new Map([
      [2, calls(2)],
      [4, calls(4, CARRIED_MAX_BYTES + CARRIED_MORE_BYTES)],
      [6, calls(6)],
    ]);
    const sent = transcriptOf(messages, HEAD, all);
    expect(sent.flatMap((m) => (m.role === 'tool_result' ? [m.callId] : []))).toEqual(['kept_6']);
    expect(sent.filter((m) => m.role === 'user')).toHaveLength(4);
  });

  it.each([1, 2, 3])('never what the person said: at %i searches a turn', async (perTurn) => {
    const shops = Array.from({ length: 8 }, (_, i) => `shop-${i}`);
    const rule = 'RULE: never show me used ones, and only shops in Quebec.';
    await t.ask(id, rule, says('Understood.'));
    for (let turn = 2; turn <= 7; turn++) {
      const queries = [...'xyz'].slice(0, perTurn).map((k) => `Acme Thing ${'abcdefg'[turn]} ${k}`);
      for (const query of queries) shelf(query, shops, `${query} of the usual length, black, new`);
      const steps = queries.map((query) => asks([search(query)]));
      await t.ask(id, `message ${turn}`, ...steps, says('Done.'));
      const sent = messagesOf(t.requests.length - perTurn - 1);
      const mine = sent.filter((m) => m.role === 'user');
      expect(mine, `turn ${turn}`).toHaveLength(turn);
      expect(JSON.stringify(mine[0])).toContain(rule);
      const answers = sent.filter((m) => JSON.stringify(m).includes('"Done."'));
      expect(answers, `turn ${turn}`).toHaveLength(turn - 2);
    }
    const last = t.requests.length - perTurn - 1;
    const kept = carried(last);
    // Every call is there, each with its result (`carried` sees to that)...
    expect(kept).toHaveLength(5 * perTurn);
    expect(messagesOf(last).filter((m) => m.role === 'tool_result')).toHaveLength(kept.length);
    // ...and some as stubs, or this would show nothing.
    expect(kept.filter((c) => 'cut_to_fit' in c.result).length).toBeGreaterThan(0);
  });

  it('an answer whose calls went stands as one whose payloads were trimmed: its ids go too', async () => {
    const shops = Array.from({ length: 8 }, (_, i) => `shop-${i}`);
    // Three searches a turn with queries this long do not fit even as stubs.
    const queries = [...'abcdefg'].map((k) =>
      [...'xyz'].map((n) => `Acme Thing ${k} ${n} ${'of steel '.repeat(20)}`.trim()),
    );
    for (const three of queries) {
      for (const query of three) shelf(query, shops, 'Acme Thing');
      await t.ask(id, 'Acme Things', asks(three.map(search)), says('Done.'));
    }
    t.requests.length = 0;
    const view = await t.ask(id, 'and?', says('{asked:1}'), says('{asked:21}'));
    const given = carried(0).map((c) => c.result.search_id);
    expect(given).not.toContain(1);
    expect(given.at(-1)).toBe(21);
    expect(t.requests).toHaveLength(2);
    expect(wordsOf(view)).toBe('<asked>');
  });

  it('when the first call does not fit the money: the oldest calls, and then the oldest words', async () => {
    const queries = ['Acme Aurora', 'Acme Borealis', 'Acme Corona'];
    for (const query of queries) {
      shelf(query, ['shop', 'mart', 'depot']);
      await t.ask(id, query, asks([search(query)]), says(`Of ${query}.`));
    }
    const nanos = 1_060_000_000;
    const standard = {
      ...PRICES.standard,
      inputNanosPerMTok: nanos,
      outputNanosPerMTok: 5 * nanos,
    };
    t.prices = { ...PRICES, standard: { ...standard, cacheWriteNanosPerMTok: 1.25 * nanos } };
    t.requests.length = 0;
    expect(wordsOf(await t.ask(id, 'and?', says('Ok.')))).toBe('Ok.');
    const asked = (request: number) =>
      carried(request).map((c) => (c.args as { query: string }).query);
    // Some calls fit and some do not; every word goes along.
    expect(asked(0)).toEqual(['Acme Corona']);
    const answers = (request: number) =>
      messagesOf(request).flatMap((m) =>
        m.role === 'assistant' && m.content[0]?.type === 'text' ? m.content[0].text : [],
      );
    expect(answers(0)).toEqual(queries.map((q) => `Of ${q}.`));
    expect(messagesOf(0).filter((m) => m.role === 'user')).toHaveLength(4);
    // With long words no call fits, and then the oldest words go, as without anything carried.
    await t.ask(id, 'q'.repeat(3_000), says('w '.repeat(1_000)));
    await t.ask(id, 'last', says('Ok.'));
    expect(asked(2)).toEqual([]);
    expect(messagesOf(2)[0]?.role).toBe('user');
    expect(answers(2).length).toBeLessThan(5);
  });

  it.each([
    [0.9, 3],
    [0.96, 2],
    [1.06, 1],
    [1.2, 0],
  ])(
    'the calls of one answer at a time: at a price of %f those of %i answers',
    async (share, left) => {
      const queries = ['Acme Aurora', 'Acme Borealis', 'Acme Corona'];
      for (const query of queries) {
        shelf(query, ['shop', 'mart', 'depot']);
        await t.ask(id, query, asks([search(query)]), says('Ok.'));
      }
      const nanos = share * 1_000_000_000;
      const dear = { inputNanosPerMTok: nanos, outputNanosPerMTok: 5 * nanos };
      const standard = { ...PRICES.standard, ...dear, cacheWriteNanosPerMTok: 1.25 * nanos };
      t.prices = { ...PRICES, standard };
      t.requests.length = 0;
      await t.ask(id, 'and?', says('Ok.'));
      const kept = carried(0).map((c) => (c.args as { query: string }).query);
      expect(kept).toEqual(queries.slice(3 - left));
      // The first that is really sent says that those before it are not here.
      const older = carried(0).map((c) => c.result.older_calls);
      expect(older).toEqual(
        kept.map((_, i) =>
          i === 0 && left < 3 ? 'none of the calls made before this one is here' : undefined,
        ),
      );
      expect(messagesOf(0).filter((m) => m.role === 'user')).toHaveLength(4);
    },
  );

  it('sixteen calls of one answer go along in 16 KiB where every title is too long to be kept', async () => {
    const shops = Array.from({ length: 12 }, (_, i) => `shop-${'s'.repeat(30)}-${i}`);
    const wide = 'é'.repeat(190);
    for (const query of ['Acme Aurora', 'Acme Borealis', 'Acme Corona']) {
      shelf(query, shops, `${query} ${wide}`);
    }
    const looks = Array.from(
      { length: 12 },
      (_, i): Call => ['get_listing', { listing_id: i + 1 }],
    );
    await t.ask(
      id,
      'all of them',
      asks(['Acme Aurora', 'Acme Borealis', 'Acme Corona'].map(search)),
      asks([['list_watches', {}], ...looks]),
      says('Found.'),
    );
    await t.ask(id, 'and?', says('Ok.'));
    const kept = carried(3);
    expect(kept).toHaveLength(16);
    const calls = messagesOf(3).slice(1, -2);
    expect(Buffer.byteLength(JSON.stringify(calls))).toBeLessThanOrEqual(CARRIED_MAX_BYTES);
    // Rows were left out to fit, and the result says how many; then a long title, not its listing.
    expect(kept[0]?.result).toMatchObject({ listings: [], left_out: 12 });
    // With no row it says so in words: "do not call these all" would be of nothing.
    expect(kept[0]?.result.list_is_cut).toBe('no row of its list is here');
    expect(kept.slice(4).map((c) => c.result.listing_id)).toEqual(looks.map((_, i) => i + 1));
    expect(kept.slice(4).some((c) => 'title' in c.result)).toBe(false);
  });

  it('a watch list is carried with eight rows at most, and says how many there were', async () => {
    for (let i = 0; i < 27; i++) t.watches.create(A, { input: urlOf(`shop-${i}`) });
    await t.ask(id, 'what do I watch?', asks([['list_watches', {}]]), says('Those.'));
    await t.ask(id, 'and?', says('Ok.'));
    const [first] = t.results(1);
    // The tool itself had left two out.
    expect([first.watches.length, first.left_out]).toEqual([25, 2]);
    const kept = carried(2)[0]?.result;
    const ids = (list: { watch_id: number }[]) => list.map((w) => w.watch_id);
    expect(ids(kept.watches)).toEqual(ids(first.watches).slice(0, CARRIED_ROWS));
    expect(kept.left_out).toBe(27 - CARRIED_ROWS);
    expect(kept.list_is_cut).toBe(CUT);
  });

  it('counts the watches of a listing that its tool had left out', async () => {
    const listing = await t.found();
    const watch = await priced(listing);
    await t.ask(id, 'that one?', asks([['get_listing', { listing_id: listing }]]), says('That.'));
    const step = schema.runStep;
    const row = t.db.orm.select().from(step).where(eq(step.toolName, 'get_listing')).get();
    const payload = row?.payload as { content: string };
    const content = JSON.stringify({ ...JSON.parse(payload.content), watches_left_out: 3 });
    t.db.orm
      .update(step)
      .set({ payload: { ...payload, content } as never })
      .where(eq(step.toolName, 'get_listing'))
      .run();
    await t.ask(id, 'and?', says('Ok.'));
    expect(carried(2)[0]?.result).toMatchObject({
      ...{ watches: [{ watch_id: watch }], watches_left_out: 3, list_is_cut: CUT },
    });
  });

  it('one result alone is cut to 3 KiB, and says how many rows went', async () => {
    const shops = Array.from({ length: 8 }, (_, i) => `shop-${i}`);
    shelf('Acme Aurora', shops, `Acme Aurora ${'é'.repeat(190)}`);
    await t.ask(id, 'Aurora', asks([search('Acme Aurora')]), says('Found.'));
    await t.ask(id, 'and?', says('Ok.'));
    const kept = carried(2)[0]?.result;
    expect(Buffer.byteLength(JSON.stringify(kept))).toBeLessThanOrEqual(CARRIED_RESULT_MAX_BYTES);
    expect(kept.listings.length).toBeGreaterThan(0);
    expect(kept.listings.length + kept.left_out).toBe(8);
    expect(kept.left_out).toBeGreaterThan(0);
    expect(kept.list_is_cut).toBe(CUT);
  });

  it.each([
    [15, 8],
    [30, 7],
    [60, 6],
    [90, 6],
    [120, 5],
  ])('of eight shops with titles of %i characters %i go along', async (length, rows) => {
    const shops = Array.from({ length: 8 }, (_, i) => `shop-${i}`);
    shelf('Acme Thing', shops, `Acme Thing ${'word '.repeat(40)}`.slice(0, length));
    await t.ask(id, 'Acme Thing', asks([search('Acme Thing')]), says('Found.'));
    await t.ask(id, 'and?', says('Ok.'));
    const kept = carried(2)[0]?.result;
    expect([kept.listings.length, kept.left_out, kept.list_is_cut]).toEqual([
      ...[rows, 8 - rows, rows === 8 ? undefined : CUT],
    ]);
  });

  it('a search is carried with eight rows at most, in the order code ranked them', async () => {
    const shops = Array.from({ length: 10 }, (_, i) => `shop-${i}`);
    shelf('Acme Aurora', shops);
    await t.ask(id, 'Aurora', asks([search('Acme Aurora')]), says('Found.'));
    await t.ask(id, 'and?', says('Ok.'));
    const [first] = t.results(1);
    const [kept] = carried(2);
    const ids = first.exact.rows.map((r: { listing_id: number }) => r.listing_id);
    const listed = kept?.result.listings.map((r: { listing_id: number }) => r.listing_id);
    expect(listed).toEqual(ids.slice(0, listed.length));
    expect(listed.length).toBeLessThanOrEqual(CARRIED_ROWS);
    expect(listed.length + kept?.result.left_out).toBe(10);
    expect(Buffer.byteLength(JSON.stringify(kept?.result))).toBeLessThanOrEqual(
      CARRIED_RESULT_MAX_BYTES,
    );
  });
});
