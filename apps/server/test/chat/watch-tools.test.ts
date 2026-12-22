// The watch tools on the real watch service: scope (R1), a stored listing and no link (R2), the
// amount guard (R3), what an update may change (R4), bounds (R6). Every write is the service's.
import { schema } from '@agentic-dasher/db';
import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { RESULT_MAX_BYTES } from '../../src/chat/tools/common.ts';
import { WATCHES_SHOWN } from '../../src/chat/tools/list-watches.ts';
import { A, B, Chat, NO_CURRENCY, urlOf } from './harness.ts';

let chat: Chat;
beforeEach(() => {
  chat = new Chat();
});
afterEach(() => chat.dispose());

const NEVER = 987_654;
const create = (listing_id: unknown, target: number | null = null, options = {}) =>
  chat.call('create_watch', { listing_id, target_price_minor: target }, options);
const update = (watch_id: number, patch: Record<string, unknown>, options = {}) =>
  chat.call(
    'update_watch',
    { watch_id, status: 'keep', target_price: 'keep', target_price_minor: null, ...patch },
    options,
  );
const said = (...userMessages: string[]) => ({ userMessages });

describe('create_watch', () => {
  it('watches a listing a search found, through the service, and says what is stored', async () => {
    const id = await chat.found({ sticker: 95_000 });
    const calls = vi.spyOn(chat.watches, 'create');
    const before = chat.world.requests.length;
    const { json, isError } = await create(id, 90_000, said('watch it under $900'));
    expect(isError).toBe(false);
    expect(calls).toHaveBeenCalledExactlyOnceWith(A, {
      input: urlOf('shop'),
      targetPrice: { amountMinor: 90_000, currency: 'CAD' },
    });
    const [row] = chat.watchRows();
    expect(json).toMatchObject({
      created: true,
      target_price_stored: true,
      listing: { listing_id: id, store: 'shop.example.ca', role: 'tracked' },
      watch: {
        watch_id: row?.id,
        status: 'active',
        target_price: { amount_minor: 90_000, currency: 'CAD' },
        lookup: { state: 'done' },
      },
    });
    expect(row).toMatchObject({ profileId: A, input: urlOf('shop'), lookupState: 'done' });
    // The tool asked nothing of any host; the sweep was told, as after the UI's own create.
    expect(chat.world.requests).toHaveLength(before);
    expect(chat.discovered).toEqual([]);
    expect(chat.sweeps).toBe(1);
  });

  it('with no target stores the service’s default drop rule', async () => {
    const { json } = await create(await chat.found());
    expect(json).toMatchObject({
      target_price_stored: false,
      watch: { target_price: null, drop_basis_points: 500 },
    });
  });

  it('returns the watch already there, unchanged, and says the target was not stored', async () => {
    const id = await chat.found();
    const first = await create(id, 90_000, said('900'));
    const again = await create(id, 80_000, said('900', 'make it 800'));
    expect(again.json).toMatchObject({
      created: false,
      already_watched: true,
      target_price_stored: false,
      watch: {
        watch_id: first.json.watch.watch_id,
        target_price: { amount_minor: 90_000, currency: 'CAD' },
      },
    });
    expect(chat.watchRows()).toHaveLength(1);
  });

  it('refuses a listing of another profile with the bytes of one that never existed', async () => {
    const theirs = await chat.found({}, { profileId: B });
    const other = await create(theirs);
    const never = await create(NEVER);
    expect(other.json.code).toBe('not_found');
    expect(other.text).toBe(never.text);
    expect(chat.watchRows()).toEqual([]);
    // The same listing, once a search of this profile finds it too.
    expect(await chat.found()).toBe(theirs);
    expect((await create(theirs)).json.created).toBe(true);
  });

  it.each(['https://evil.example/x', '1', 1.5, 0, -1, null])(
    'refuses %j as a listing id, and asks nothing of any host',
    async (id) => {
      const { json } = await create(id);
      expect(json).toMatchObject({ code: 'invalid_arguments', unrun: true });
      expect(chat.world.requests).toEqual([]);
      expect(chat.discovered).toEqual([]);
      expect(chat.watchRows()).toEqual([]);
    },
  );

  it('has no argument for a link, a profile, a market or a currency', async () => {
    const id = await chat.found();
    for (const extra of [
      { url: 'https://evil.example/x' },
      { profile_id: B },
      { currency: 'USD' },
      { market: 'US' },
    ]) {
      const args = { listing_id: id, target_price_minor: null, ...extra };
      expect((await chat.call('create_watch', args)).json.code).toBe('invalid_arguments');
    }
    expect(chat.watchRows()).toEqual([]);
  });

  it.each<[string, number, string[]]>([
    ['in words', 90_000, ['nine hundred']],
    ['nowhere', 85_000, ['watch this one']],
    ['a digit short', 9_000, ['under $900']],
    ['one cent off', 90_001, ['under $900']],
  ])('refuses an amount the person wrote %s', async (_, amount, messages) => {
    const { json, isError } = await create(await chat.found(), amount, said(...messages));
    expect(isError).toBe(true);
    expect(json.code).toBe('amount_not_stated');
    expect(json.hint).not.toMatch(/\d/);
    expect(chat.watchRows()).toEqual([]);
  });

  it('does not count a number only the store’s page holds', async () => {
    const id = await chat.found({ title: 'Widget Pro 850', sticker: 85_000 });
    const { json } = await create(id, 85_000, said('watch it'));
    expect(json.code).toBe('amount_not_stated');
  });

  it('scales by the listing’s own currency', async () => {
    const id = await chat.found({ currency: 'JPY', sticker: 32_000 });
    expect((await create(id, 3_000_000, said('under 30000'))).json.code).toBe('amount_not_stated');
    const { json } = await create(id, 30_000, said('under 30000'));
    expect(json.watch.target_price).toEqual({ amount_minor: 30_000, currency: 'JPY' });
  });

  it('refuses a target with no currency read, or another currency than the last search saw', async () => {
    const id = await chat.found(NO_CURRENCY);
    expect((await create(id, 90_000, said('900'))).json.code).toBe('no_currency_yet');
    const moved = await chat.found({}, { url: urlOf('moved') });
    chat.db.orm
      .update(schema.listing)
      .set({ currency: 'USD' })
      .where(eq(schema.listing.id, moved))
      .run();
    expect((await create(moved, 90_000, said('900'))).json.code).toBe('currency_mismatch');
    expect(chat.watchRows()).toEqual([]);
    expect((await create(moved)).json.created).toBe(true);
  });

  it('refuses a listing its address does not name: a watch would follow another one', async () => {
    const id = await chat.found();
    const set = (urlCanonical: string) =>
      chat.db.orm
        .update(schema.listing)
        .set({ urlCanonical })
        .where(eq(schema.listing.id, id))
        .run();
    set(`${urlOf('shop')}#variant=v2`);
    expect((await create(id)).json.code).toBe('listing_not_watchable');
    // Kept under the bare storefront, while the address names the /en-ca one.
    set('https://shop.example.ca/en-ca/products/widget-pro');
    expect((await create(id)).json.code).toBe('listing_not_watchable');
    expect(chat.watchRows()).toEqual([]);
  });

  it('leaves a gone listing’s lookup, which searches shops, to the job', async () => {
    const id = await chat.found();
    chat.db.orm.update(schema.listing).set({ goneAt: chat.world.clock.iso }).run();
    const before = chat.world.requests.length;
    const { json } = await create(id);
    expect(json).toMatchObject({ created: true, watch: { lookup: { state: 'queued' } } });
    expect(chat.discovered).toEqual([]);
    expect(chat.world.requests).toHaveLength(before);
    await chat.watches.runDueLookups(new AbortController().signal);
    expect(chat.discovered).toEqual(['Widget Pro']);
  });

  it('keeps the saved watch when its lookup throws, and tells the log', async () => {
    const id = await chat.found();
    vi.spyOn(chat.watches, 'runLookup').mockRejectedValue(new Error('locked'));
    const { json } = await create(id);
    expect(json).toMatchObject({ created: true, watch: { lookup: { state: 'queued' } } });
    expect(chat.errors).toEqual(['Error: locked']);
  });

  it('writes nothing with no market or once the run is stopped', async () => {
    const id = await chat.found();
    expect((await create(id, null, { market: null })).json.code).toBe('market_not_set');
    expect((await create(id, null, { signal: AbortSignal.abort() })).json.code).toBe('stopped');
    expect(chat.watchRows()).toEqual([]);
  });
});

describe('update_watch', () => {
  async function watched(profileId = A): Promise<number> {
    const id = await chat.found({}, { profileId });
    return (await create(id, null, { profileId })).json.watch.watch_id;
  }

  it('pauses, resumes, sets and clears the target through the service’s update', async () => {
    const id = await watched();
    const calls = vi.spyOn(chat.watches, 'update');
    expect((await update(id, { status: 'pause' })).json.watch.status).toBe('paused');
    expect((await update(id, { status: 'resume' })).json.watch.status).toBe('active');
    const set = { target_price: 'set', target_price_minor: 80_000 };
    expect((await update(id, set, said('make it 800'))).json.watch.target_price).toEqual({
      amount_minor: 80_000,
      currency: 'CAD',
    });
    expect((await update(id, { target_price: 'clear' })).json.watch.target_price).toBeNull();
    expect(calls.mock.calls).toEqual([
      [A, id, { paused: true }],
      [A, id, { paused: false }],
      [A, id, { targetPrice: { amountMinor: 80_000, currency: 'CAD' } }],
      [A, id, { targetPrice: null }],
    ]);
  });

  it('refuses another profile’s watch with the bytes of one that never existed', async () => {
    const theirs = await watched(B);
    const other = await update(theirs, { status: 'pause' });
    const never = await update(NEVER, { status: 'pause' });
    expect(other.json.code).toBe('not_found');
    expect(other.text).toBe(never.text);
    expect(chat.watches.get(B, theirs).watch.status).toBe('active');
  });

  it('refuses an amount the person did not write', async () => {
    const id = await watched();
    const set = { target_price: 'set', target_price_minor: 80_000 };
    const { json } = await update(id, set, said('lower it a bit'));
    expect(json.code).toBe('amount_not_stated');
    expect(chat.watches.get(A, id).watch.rules.targetPrice).toBeNull();
  });

  it('takes the watch’s own currency over its listing’s, once it has one', async () => {
    const id = await watched();
    chat.db.orm.update(schema.watch).set({ currency: 'JPY' }).run();
    const set = (target_price_minor: number) => ({ target_price: 'set', target_price_minor });
    expect((await update(id, set(80_000), said('800'))).json.code).toBe('amount_not_stated');
    expect((await update(id, set(800), said('800'))).json.watch.target_price).toEqual({
      amount_minor: 800,
      currency: 'JPY',
    });
  });

  it('refuses a target while no currency is known', async () => {
    const id = await watched();
    chat.db.orm.update(schema.listing).set({ currency: 'unknown' }).run();
    const set = { target_price: 'set', target_price_minor: 80_000 };
    expect((await update(id, set, said('800'))).json.code).toBe('no_currency_yet');
  });

  it('cannot delete a watch, nor touch its other rules, its reference or anything else', async () => {
    const id = await watched();
    const row = chat.watchRows();
    for (const patch of [
      { status: 'archive' },
      { status: 'delete' },
      { status: 'pause', archived: true },
      { status: 'pause', drop_basis_points: 100 },
      { status: 'pause', cooldown_seconds: 3_600 },
      { status: 'pause', restock: true },
      { status: 'pause', reference_price_minor: 1 },
      { status: 'pause', channel: 'x' },
      { target_price: 'set' },
      { target_price_minor: 80_000 },
      {},
    ]) {
      expect((await update(id, patch, said('800'))).json.code, JSON.stringify(patch)).toBe(
        'invalid_arguments',
      );
    }
    expect(chat.watchRows()).toEqual(row);
  });

  it('answers a deleted watch with the service’s refusal', async () => {
    const id = await watched();
    chat.watches.archive(A, id);
    expect((await update(id, { status: 'pause' })).json.code).toBe('archived');
  });
});

describe('list_watches', () => {
  it('lists this profile’s watches only, newest first, each with its first tracked listing', async () => {
    const mine = await create(await chat.found());
    await create(await chat.found({}, { profileId: B, url: urlOf('b') }), null, { profileId: B });
    chat.world.clock.ms += 1_000;
    const named = chat.watches.create(A, { input: 'Anker <b> hub' }).watch.id;
    const { json } = await chat.call('list_watches', {});
    expect(json.left_out).toBe(0);
    expect(json.watches).toMatchObject([
      {
        watch_id: named,
        name: '<data name="watch_name">"Anker \\u003cb\\u003e hub"</data>',
        first_tracked_listing: null,
      },
      {
        watch_id: mine.json.watch.watch_id,
        name: null,
        // A search's price is not the watch's: no sweep has read one yet.
        first_tracked_listing: {
          store: 'shop.example.ca',
          title: '<data name="title">"Widget Pro"</data>',
          price: { amount_minor: null, currency: 'unknown' },
          price_freshness: 'none',
        },
      },
    ]);
  });

  it('shows at most 25 watches within 16 KiB, and counts the rest', async () => {
    for (let i = 0; i < 30; i++) chat.watches.create(A, { input: `Widget ${i}` });
    const short = await chat.call('list_watches', {});
    expect(short.json.watches).toHaveLength(WATCHES_SHOWN);
    expect(short.json.left_out).toBe(5);
    for (let i = 0; i < 30; i++) chat.watches.create(A, { input: `${i} ${'<é'.repeat(200)}` });
    const long = await chat.call('list_watches', {});
    expect(Buffer.byteLength(long.text, 'utf8')).toBeLessThanOrEqual(RESULT_MAX_BYTES);
    expect(long.json.watches.length).toBeGreaterThan(0);
    expect(long.json.watches.length + long.json.left_out).toBe(60);
  });
});
