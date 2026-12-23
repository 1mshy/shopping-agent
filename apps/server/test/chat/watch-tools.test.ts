// The watch tools propose (R9): their scope (R1), a stored listing and no link (R2), the amount guard
// (R3), what an update may ask for (R4), bounds (R6), and that they write no watch. What a confirmed
// proposal writes is apply.test.ts.
import { schema } from '@agentic-dasher/db';
import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { newRunCounts } from '../../src/chat/scope.ts';
import { RESULT_MAX_BYTES } from '../../src/chat/tools/common.ts';
import { WATCHES_SHOWN } from '../../src/chat/tools/list-watches.ts';
import { A, B, Chat, NO_CURRENCY, urlOf } from './harness.ts';

let chat: Chat;
beforeEach(() => {
  chat = new Chat();
});
afterEach(() => chat.dispose());

const NEVER = 987_654;
const create = (listing_id: unknown, target_price: 'none' | 'ask' = 'none', options = {}) =>
  chat.call('create_watch', { listing_id, target_price }, options);
const update = (watch_id: number, patch: Record<string, unknown>, options = {}) =>
  chat.call('update_watch', { watch_id, status: 'keep', target_price: 'keep', ...patch }, options);
const said = (...userMessages: string[]) => ({ userMessages });
/** A watch on a listing's address, made as the UI makes one. */
async function watched(url = urlOf('shop'), profileId = A): Promise<number> {
  const { id } = chat.watches.create(profileId, { input: url }).watch;
  await chat.watches.runLookup(id);
  return id;
}
const setListing = (id: number, set: Partial<typeof schema.listing.$inferInsert>) =>
  chat.db.orm.update(schema.listing).set(set).where(eq(schema.listing.id, id)).run();

describe('create_watch', () => {
  it('proposes: no watch row, no lookup, no sweep, no request, and says it is not done', async () => {
    const id = await chat.found({ sticker: 95_000 });
    const lookup = vi.spyOn(chat.watches, 'runLookup');
    const write = vi.spyOn(chat.watches, 'create');
    const requests = chat.world.requests.length;
    const { json, isError } = await create(id, 'ask', said('watch it under $900'));
    expect(isError).toBe(false);
    expect(json).toMatchObject({
      proposal_id: 1,
      status: 'awaiting_confirmation',
      done: false,
      would_store: {
        listing_id: id,
        store: '<data name="store">"shop.example.ca"</data>',
        title: '<data name="title">"Widget Pro"</data>',
        target_price: { asked_on_screen: true, currency: 'CAD' },
        with_none_given: { target_price: null, drop_basis_points: 500, restock_alert: false },
      },
    });
    // Nothing it is told holds an amount it could repeat.
    expect(JSON.stringify(json)).not.toMatch(/900|amount_minor/);
    expect(chat.proposals.all).toEqual([
      {
        kind: 'create_watch',
        profileId: A,
        listingId: id,
        targetPrice: 'ask',
      },
    ]);
    expect(chat.watchRows()).toEqual([]);
    expect(lookup).not.toHaveBeenCalled();
    expect(write).not.toHaveBeenCalled();
    expect(chat.sweeps).toBe(0);
    expect(chat.world.requests).toHaveLength(requests);
    expect(chat.discovered).toEqual([]);
  });

  it('with no target shows the service’s default drop rule, for a gone listing too', async () => {
    const id = await chat.found();
    setListing(id, { goneAt: chat.world.clock.iso });
    const { json } = await create(id);
    expect(json.would_store).toMatchObject({ target_price: null, drop_basis_points: 500 });
    expect(chat.discovered).toEqual([]);
  });

  it('answers a listing already watched with that watch, and proposes nothing', async () => {
    const id = await chat.found();
    const watch = await watched();
    chat.watches.update(A, watch, { targetPrice: { amountMinor: 90_000, currency: 'CAD' } });
    const { json, isError } = await create(id, 'ask', said('make it 800'));
    expect(isError).toBe(false);
    expect(json).toMatchObject({
      already_watched: true,
      watch: { watch_id: watch, target_price: { amount_minor: 90_000, currency: 'CAD' } },
    });
    expect(chat.proposals.all).toEqual([]);
    // Another profile's watch there is not this person's.
    await chat.found({}, { profileId: B });
    expect((await create(id, 'none', { profileId: B })).json.proposal_id).toBe(1);
  });

  it('answers a watch there that has not looked its listing up yet with a code of its own', async () => {
    const id = await chat.found();
    const watch = chat.watches.create(A, { input: urlOf('shop') }).watch.id;
    const { json } = await create(id);
    expect(json.code).toBe('watch_lookup_pending');
    expect(json.hint).toContain('try again');
    expect(json.hint).not.toContain('variant');
    expect(chat.proposals.all).toEqual([]);
    // One whose lookup ended without it is not on its way.
    const lookup = (state: 'queued' | 'failed') =>
      chat.db.orm
        .update(schema.watch)
        .set({
          lookupState: state,
          lookupDueAt: state === 'queued' ? chat.world.clock.iso : null,
          lookupError: state === 'queued' ? null : 'link_not_url',
        })
        .run();
    lookup('failed');
    expect((await create(id)).json.code).toBe('listing_not_watchable');
    lookup('queued');
    await chat.watches.runLookup(watch);
    expect((await create(id)).json.already_watched).toBe(true);
    // A listing the person excluded is not waiting for a lookup, though one is queued again.
    chat.watches.setListingRole(A, watch, id, 'exclude');
    lookup('queued');
    expect((await create(id)).json.code).toBe('listing_not_watchable');
  });

  it('refuses a listing whose watch was switched to another variant: never already_watched', async () => {
    const id = await chat.found();
    const watch = await watched();
    setListing(id, {
      variantsSeen: {
        observedAt: '2026-12-08T10:00:00.000Z',
        chosen: 'sku:A',
        seen: [
          { key: 'sku:A', label: 'A', selector: { sku: 'A' } },
          { key: 'sku:B', label: 'B', selector: { sku: 'B' } },
        ],
      },
    });
    const next = chat.watches.switchVariant(A, watch, id, 'sku:B');
    expect(next.listingId).not.toBe(id);
    const { json } = await create(id);
    expect(json.code).toBe('listing_not_watchable');
    expect(json.what_the_engine_saw).toContain('at this address, which follows another listing');
    expect(chat.proposals.all).toEqual([]);
  });

  it('refuses a listing of another profile with the bytes of one that never existed', async () => {
    const theirs = await chat.found({}, { profileId: B });
    const other = await create(theirs);
    const never = await create(NEVER);
    expect(other.json.code).toBe('not_found');
    expect(other.text).toBe(never.text);
    expect(chat.proposals.all).toEqual([]);
    // The same listing, once a search of this profile finds it too.
    expect(await chat.found()).toBe(theirs);
    expect((await create(theirs)).json.proposal_id).toBe(1);
  });

  it.each(['https://evil.example/x', '1', 1.5, 0, -1, null])(
    'refuses %j as a listing id, and asks nothing of any host',
    async (id) => {
      const { json } = await create(id);
      expect(json).toMatchObject({ code: 'invalid_arguments', unrun: true });
      expect(chat.world.requests).toEqual([]);
      expect(chat.discovered).toEqual([]);
      expect(chat.proposals.all).toEqual([]);
    },
  );

  it('has no argument for a link, a profile, a market, a currency or an amount', async () => {
    const id = await chat.found();
    for (const extra of [
      { url: 'https://evil.example/x' },
      { profile_id: B },
      { currency: 'USD' },
      { market: 'US' },
      { target_price_minor: 90_000 },
      { target_price: { amount_minor: 90_000, currency: 'CAD' } },
    ]) {
      const args = { listing_id: id, target_price: 'none', ...extra };
      expect((await chat.call('create_watch', args)).json.code).toBe('invalid_arguments');
    }
    expect(chat.proposals.all).toEqual([]);
  });

  it('does not count a proposal the store did not keep', async () => {
    const counts = newRunCounts();
    const proposals = {
      add: () => {
        throw new Error('locked');
      },
    };
    const { json } = await create(await chat.found(), 'none', { counts, services: { proposals } });
    expect(json.code).toBe('tool_failed');
    expect(counts.proposals).toBe(0);
  });

  it('asks in the listing’s own currency, whatever the person wrote and the page holds', async () => {
    const id = await chat.found({ title: 'Widget Pro 850', currency: 'JPY', sticker: 32_000 });
    const { json } = await create(id, 'ask', said('under 300 CAD'));
    expect(json.would_store.target_price).toEqual({ asked_on_screen: true, currency: 'JPY' });
  });

  it('asks for no target with no currency read, or another currency than the last search saw', async () => {
    const counts = newRunCounts();
    const id = await chat.found(NO_CURRENCY);
    const { json, isError } = await create(id, 'ask', { ...said('900'), counts });
    expect([isError, json.code]).toEqual([true, 'no_currency_yet']);
    expect(json.hint).not.toMatch(/\d/);
    const moved = await chat.found({}, { url: urlOf('moved') });
    setListing(moved, { currency: 'USD' });
    expect((await create(moved, 'ask', { counts })).json.code).toBe('currency_mismatch');
    expect(chat.proposals.all).toEqual([]);
    expect(counts.proposals).toBe(0);
    expect((await create(moved)).json.proposal_id).toBe(1);
  });

  it('refuses a listing its address does not name: a watch would follow another one', async () => {
    const id = await chat.found();
    setListing(id, { urlCanonical: `${urlOf('shop')}#variant=v2` });
    expect((await create(id)).json.code).toBe('listing_not_watchable');
    // Kept under the bare storefront, while the address names the /en-ca one.
    setListing(id, { urlCanonical: 'https://shop.example.ca/en-ca/products/widget-pro' });
    expect((await create(id)).json.code).toBe('listing_not_watchable');
    // Kept under another store than its address names.
    setListing(id, { urlCanonical: urlOf('elsewhere') });
    expect((await create(id)).json.code).toBe('listing_not_watchable');
    expect(chat.proposals.all).toEqual([]);
  });

  it('proposes nothing with no market or once the run is stopped', async () => {
    const id = await chat.found();
    expect((await create(id, 'none', { market: null })).json.code).toBe('market_not_set');
    expect((await create(id, 'none', { signal: AbortSignal.abort() })).json.code).toBe('stopped');
    expect(chat.proposals.all).toEqual([]);
  });
});

describe('update_watch', () => {
  const ask = { target_price: 'ask' };

  it('proposes a pause, a resume, a target and its clearing, and changes nothing', async () => {
    const id = await watched();
    const listing = chat.listing(urlOf('shop')).id;
    setListing(listing, { currency: 'CAD' });
    const before = JSON.stringify(chat.watchRows());
    const write = vi.spyOn(chat.watches, 'update');
    const answers = [
      await update(id, { status: 'pause' }),
      await update(id, { status: 'resume' }),
      await update(id, ask, said('make it 800')),
      await update(id, { target_price: 'clear' }),
    ];
    const none = { target_price: null, drop_basis_points: 500, restock_alert: false };
    const asked = { asked_on_screen: true, currency: 'CAD' };
    expect(answers.map((a) => a.json.would_store)).toEqual(
      [
        { status: 'paused', ...none },
        { status: 'active', ...none },
        { status: 'active', target_price: asked, with_none_given: none },
        { status: 'active', ...none },
      ].map((w) => ({ watch_id: id, ...w })),
    );
    const rules = { targetPrice: null, dropBasisPoints: 500, restock: false };
    const held = { paused: false, ...rules, listingIds: [listing] };
    const base = { kind: 'update_watch', profileId: A, watchId: id, before: held };
    expect(chat.proposals.all).toEqual([
      { ...base, paused: true, targetPrice: { change: 'keep' } },
      { ...base, paused: false, targetPrice: { change: 'keep' } },
      { ...base, paused: null, targetPrice: { change: 'ask' } },
      { ...base, paused: null, targetPrice: { change: 'clear' } },
    ]);
    expect(write).not.toHaveBeenCalled();
    expect(JSON.stringify(chat.watchRows())).toBe(before);
  });

  it('shows a clear as it would be stored, and carries what the watch held', async () => {
    const id = await watched();
    const price = { amountMinor: 65_000, currency: 'CAD' } as const;
    chat.watches.update(A, id, { targetPrice: price, dropBasisPoints: null, restock: true });
    const cleared = await update(id, { status: 'pause', target_price: 'clear' });
    expect(cleared.json.would_store).toEqual({
      watch_id: id,
      status: 'paused',
      target_price: null,
      drop_basis_points: null,
      restock_alert: true,
    });
    expect(chat.proposals.all[0]).toMatchObject({
      before: { paused: false, targetPrice: price, dropBasisPoints: null, restock: true },
    });
    // Kept when the proposal does not touch it.
    const kept = await update(id, { status: 'pause' });
    expect(kept.json.would_store.target_price).toEqual({ amount_minor: 65_000, currency: 'CAD' });
    // Asked for another, the present one is what stays when none is given.
    setListing(chat.listing(urlOf('shop')).id, { currency: 'CAD' });
    const asked = await update(id, ask);
    expect(asked.json.would_store.with_none_given).toEqual({
      target_price: { amount_minor: 65_000, currency: 'CAD' },
      drop_basis_points: null,
      restock_alert: true,
    });
  });

  it('refuses another profile’s watch with the bytes of one that never existed', async () => {
    const theirs = await watched(urlOf('shop'), B);
    const other = await update(theirs, { status: 'pause' });
    const never = await update(NEVER, { status: 'pause' });
    expect(other.json.code).toBe('not_found');
    expect(other.text).toBe(never.text);
    expect(chat.proposals.all).toEqual([]);
  });

  it('takes the watch’s own currency over its listing’s, once it has one', async () => {
    await chat.found();
    const id = await watched();
    chat.db.orm.update(schema.watch).set({ currency: 'JPY' }).run();
    expect((await update(id, ask, said('800'))).json.would_store.target_price).toEqual({
      asked_on_screen: true,
      currency: 'JPY',
    });
  });

  it('before its first read takes the currency its tracked listings share, or none', async () => {
    const cad = await chat.found();
    const usd = await chat.found({}, { url: urlOf('us') });
    setListing(usd, { currency: 'USD' });
    const id = await watched();
    const follow = (role: 'tracked' | 'excluded') =>
      chat.db.orm
        .insert(schema.watchListing)
        .values({ profileId: A, watchId: id, listingId: usd, role, addedBy: 'user' })
        .onConflictDoUpdate({
          target: [schema.watchListing.watchId, schema.watchListing.listingId],
          set: { role },
        })
        .run();
    // Listings in two currencies: no one currency the amount could be in.
    follow('tracked');
    expect((await update(id, ask)).json.code).toBe('no_currency_yet');
    // One the watch does not track says nothing.
    follow('excluded');
    const { json } = await update(id, ask);
    expect(json.would_store.target_price).toEqual({ asked_on_screen: true, currency: 'CAD' });
    setListing(cad, { currency: 'unknown' });
    expect((await update(id, ask)).json.code).toBe('no_currency_yet');
  });

  it('cannot delete a watch, nor touch its other rules, its reference or anything else', async () => {
    const id = await watched();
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
      { target_price: 80_000 },
      { target_price: 'ask', target_price_minor: 80_000 },
      {},
    ]) {
      expect((await update(id, patch, said('800'))).json.code, JSON.stringify(patch)).toBe(
        'invalid_arguments',
      );
    }
    expect(chat.proposals.all).toEqual([]);
  });

  it('answers a deleted watch as archived', async () => {
    const id = await watched();
    chat.watches.archive(A, id);
    expect((await update(id, { status: 'pause' })).json.code).toBe('archived');
    expect(chat.proposals.all).toEqual([]);
  });
});

describe('list_watches', () => {
  it('lists this profile’s watches only, newest first, each with its first tracked listing', async () => {
    await chat.found();
    const mine = await watched();
    await watched(urlOf('b'), B);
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
        watch_id: mine,
        name: null,
        // A search's price is not the watch's: no sweep has read one yet.
        first_tracked_listing: {
          store: '<data name="store">"shop.example.ca"</data>',
          title: '<data name="title">"Widget Pro"</data>',
          price: { amount_minor: null, currency: 'unknown' },
          price_freshness: 'none',
        },
      },
    ]);
  });

  it('names a reference worked out from reads as that, never as a verified one', async () => {
    const id = await watched();
    const reference = async (kind: 'median_verified' | 'user_confirmed') => {
      chat.db.orm
        .update(schema.watch)
        .set({ currency: 'CAD', referencePrice: 8_000, referenceKind: kind })
        .where(eq(schema.watch.id, id))
        .run();
      return (await chat.call('list_watches', {})).json.watches[0].reference;
    };
    const price = { amount_minor: 8_000, currency: 'CAD' };
    expect(await reference('median_verified')).toEqual({
      price,
      kind: 'worked_out_from_recent_prices',
    });
    expect(await reference('user_confirmed')).toEqual({ price, kind: 'user_confirmed' });
  });

  it('shows no listing the watch does not track', async () => {
    const first = await chat.found();
    const id = await watched();
    chat.watches.setListingRole(A, id, first, 'exclude');
    const shown = async () =>
      (await chat.call('list_watches', {})).json.watches[0].first_tracked_listing;
    expect(await shown()).toBeNull();
    const second = await chat.found({}, { url: urlOf('other') });
    chat.db.orm
      .insert(schema.watchListing)
      .values({ profileId: A, watchId: id, listingId: second, role: 'tracked', addedBy: 'user' })
      .run();
    expect((await shown()).listing_id).toBe(second);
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
