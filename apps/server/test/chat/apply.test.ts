// What a confirmed proposal writes (R9): through the service functions the UI's routes call, checked
// again at that moment, and nothing half-written on a refusal.
import { schema } from '@agentic-dasher/db';
import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { WatchProposal } from '../../src/chat/proposals.ts';
import { A, B, Chat, urlOf } from './harness.ts';

let chat: Chat;
beforeEach(() => {
  chat = new Chat();
});
afterEach(() => chat.dispose());

const CAD = (amountMinor: number) => ({ amountMinor, currency: 'CAD' as const });
const NEVER = 987_654;
const creating = (
  listingId: number,
  targetPrice: Extract<WatchProposal, { kind: 'create_watch' }>['targetPrice'] = null,
  profileId = A,
): WatchProposal => ({ kind: 'create_watch', profileId, listingId, targetPrice });
const updating = (
  watchId: number,
  patch: Partial<Extract<WatchProposal, { kind: 'update_watch' }>>,
): WatchProposal => ({
  kind: 'update_watch',
  profileId: A,
  watchId,
  paused: null,
  targetPrice: { change: 'keep' },
  ...patch,
});
const everything = () =>
  JSON.stringify([
    chat.watchRows(),
    chat.db.orm.select().from(schema.watchListing).all(),
    chat.db.orm.select().from(schema.listing).all(),
    chat.db.orm.select().from(schema.listingCheck).all(),
  ]);
const setCurrency = (id: number, currency: 'USD' | 'unknown') =>
  chat.db.orm.update(schema.listing).set({ currency }).where(eq(schema.listing.id, id)).run();
async function refused(proposal: WatchProposal, code: string, profileId = A) {
  const before = everything();
  const applied = await chat.apply(proposal, profileId);
  expect(applied).toMatchObject({ ok: false, refusal: { code } });
  expect(everything()).toBe(before);
  return JSON.stringify(applied);
}

describe('a confirmed create_watch', () => {
  it('writes the watch the UI’s own create writes, from the tool’s own proposal', async () => {
    const id = await chat.found({ sticker: 95_000 });
    const args = { listing_id: id, target_price_minor: 90_000 };
    await chat.call('create_watch', args, { userMessages: ['watch it under $900'] });
    const calls = vi.spyOn(chat.watches, 'create');
    const requests = chat.world.requests.length;
    const applied = await chat.apply();
    expect(calls).toHaveBeenCalledExactlyOnceWith(A, {
      input: urlOf('shop'),
      targetPrice: CAD(90_000),
    });
    const [row] = chat.watchRows();
    expect(row).toMatchObject({
      profileId: A,
      input: urlOf('shop'),
      lookupState: 'done',
      rules: { targetPrice: CAD(90_000), dropBasisPoints: null, restock: false },
    });
    expect(applied).toMatchObject({
      ok: true,
      created: true,
      watch: { id: row?.id, status: 'active', lookup: { state: 'done' } },
    });
    expect(chat.watches.get(A, row?.id as number).listings).toMatchObject([
      { listingId: id, role: 'tracked' },
    ]);
    expect(chat.sweeps).toBe(1);
    expect(chat.world.requests).toHaveLength(requests);
  });

  it('with no target stores the default drop rule', async () => {
    const applied = await chat.apply(creating(await chat.found()));
    expect(applied.ok && applied.watch.rules).toMatchObject({
      targetPrice: null,
      dropBasisPoints: 500,
    });
  });

  it('confirmed twice, answers the watch already there', async () => {
    const proposal = creating(await chat.found(), CAD(90_000));
    const first = await chat.apply(proposal);
    const lookup = vi.spyOn(chat.watches, 'runLookup');
    const again = await chat.apply(proposal);
    expect(lookup).not.toHaveBeenCalled();
    expect(again).toMatchObject({ ok: true, created: false });
    expect(again.ok && first.ok && again.watch.id === first.watch.id).toBe(true);
    expect(chat.watchRows()).toHaveLength(1);
  });

  it('refuses once a watch at that address does not track the listing', async () => {
    const id = await chat.found();
    const applied = await chat.apply(creating(id));
    if (!applied.ok) throw new Error('not applied');
    chat.watches.setListingRole(A, applied.watch.id, id, 'exclude');
    await refused(creating(id), 'listing_not_watchable');
  });

  it('makes a new watch once the earlier one was deleted', async () => {
    const id = await chat.found();
    const first = await chat.apply(creating(id));
    if (!first.ok) throw new Error('not applied');
    chat.watches.archive(A, first.watch.id);
    const second = await chat.apply(creating(id));
    expect(second).toMatchObject({ ok: true, created: true, watch: { status: 'active' } });
    expect(chat.watchRows()).toHaveLength(2);
  });

  it('refuses a listing whose address no longer names it, and no market', async () => {
    const id = await chat.found();
    chat.market = null;
    await refused(creating(id), 'market_not_set');
    chat.db.orm
      .update(schema.listing)
      .set({ urlCanonical: `${urlOf('shop')}#variant=v2` })
      .run();
    await refused(creating(id), 'listing_not_watchable');
  });

  it('refuses a target in another currency than the listing has now', async () => {
    const id = await chat.found();
    await refused(creating(id, { amountMinor: 90_000, currency: 'USD' }), 'currency_mismatch');
    setCurrency(id, 'unknown');
    await refused(creating(id, CAD(90_000)), 'no_currency_yet');
  });

  it('hands the signal to the lookup, which for a gone listing searches at once', async () => {
    const id = await chat.found();
    chat.db.orm.update(schema.listing).set({ goneAt: chat.world.clock.iso }).run();
    const lookup = vi.spyOn(chat.watches, 'runLookup');
    const { signal } = new AbortController();
    const applied = await chat.apply(creating(id), A, signal);
    expect(applied).toMatchObject({ ok: true, created: true });
    expect(lookup.mock.calls[0]?.[1]).toBe(signal);
    expect(chat.discovered).toEqual(['Widget Pro']);
  });

  it('keeps the saved watch when its lookup throws, and tells the log', async () => {
    vi.spyOn(chat.watches, 'runLookup').mockRejectedValue(new Error('locked'));
    const applied = await chat.apply(creating(await chat.found()));
    expect(applied).toMatchObject({ ok: true, watch: { lookup: { state: 'queued' } } });
    expect(chat.errors).toEqual(['Error: locked']);
  });
});

describe('a confirmed update_watch', () => {
  async function watched(): Promise<{ id: number; listing: number }> {
    const listing = await chat.found();
    const applied = await chat.apply(creating(listing));
    if (!applied.ok) throw new Error('not applied');
    return { id: applied.watch.id, listing };
  }

  it('pauses, resumes, sets and clears the target through the service’s update', async () => {
    const { id } = await watched();
    const calls = vi.spyOn(chat.watches, 'update');
    await chat.apply(updating(id, { paused: true }));
    await chat.apply(updating(id, { paused: false }));
    const set = await chat.apply(
      updating(id, { targetPrice: { change: 'set', price: CAD(80_000) } }),
    );
    expect(set).toMatchObject({
      ok: true,
      created: false,
      watch: { status: 'active', rules: { targetPrice: CAD(80_000) } },
    });
    const cleared = await chat.apply(updating(id, { targetPrice: { change: 'clear' } }));
    expect(cleared.ok && cleared.watch.rules.targetPrice).toBeNull();
    expect(calls.mock.calls).toEqual([
      [A, id, { paused: true }],
      [A, id, { paused: false }],
      [A, id, { targetPrice: CAD(80_000) }],
      [A, id, { targetPrice: null }],
    ]);
  });

  it('refuses an archived watch in the service’s own words, a target included', async () => {
    const { id } = await watched();
    chat.watches.archive(A, id);
    await refused(updating(id, { paused: true }), 'archived');
    const price = { amountMinor: 1, currency: 'USD' } as const;
    const text = await refused(updating(id, { targetPrice: { change: 'set', price } }), 'archived');
    expect(text).toContain('an archived watch cannot change');
  });

  it('refuses a target in another currency than the watch has now', async () => {
    const { id, listing } = await watched();
    const target = updating(id, {
      paused: true,
      targetPrice: { change: 'set', price: CAD(80_000) },
    });
    setCurrency(listing, 'USD');
    await refused(target, 'currency_mismatch');
    setCurrency(listing, 'unknown');
    await refused(target, 'no_currency_yet');
  });
});

describe('a proposal of another profile', () => {
  it('answers as an id that never existed, though both profiles found the listing', async () => {
    const id = await chat.found();
    expect(await chat.found({}, { profileId: B })).toBe(id);
    const theirs = await refused(creating(id, null, B), 'not_found');
    expect(theirs).toBe(await refused(creating(NEVER), 'not_found'));
    const watch = chat.watches.create(B, { input: urlOf('shop') }).watch.id;
    const update = await refused(updating(watch, { profileId: B, paused: true }), 'not_found');
    expect(update).toBe(await refused(updating(NEVER, { paused: true }), 'not_found'));
    // Nor does naming this profile open the other's watch.
    await refused(updating(watch, { paused: true }), 'not_found');
  });

  it('that is malformed is an error, not a refusal', async () => {
    const bad = { ...creating(1), listingId: 'x' } as unknown as WatchProposal;
    await expect(chat.apply(bad)).rejects.toThrow();
  });
});
