// What a confirmed proposal writes (R9): through the service functions the UI's routes call, checked
// again at that moment, and nothing half-written on a refusal.
import { schema } from '@agentic-dasher/db';
import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Answer, WatchProposal } from '../../src/chat/proposals.ts';
import { checkListing } from '../../src/sweep/index.ts';
import { WatchError } from '../../src/watches/index.ts';
import { noNetwork, readOf } from '../sweep/harness.ts';
import { A, B, CA, Chat, urlOf } from './harness.ts';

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
  // A new watch with the default rule.
  before: { paused: false, targetPrice: null, dropBasisPoints: 500, restock: false },
  ...patch,
});
const held = { paused: false, targetPrice: null, dropBasisPoints: 500, restock: false };
const everything = () =>
  JSON.stringify([
    chat.watchRows(),
    chat.db.orm.select().from(schema.watchListing).all(),
    chat.db.orm.select().from(schema.listing).all(),
    chat.db.orm.select().from(schema.listingCheck).all(),
  ]);
const setCurrency = (id: number, currency: 'USD' | 'unknown') =>
  chat.db.orm.update(schema.listing).set({ currency }).where(eq(schema.listing.id, id)).run();
const applying = (proposal: WatchProposal | undefined, answer: Answer) =>
  chat.apply(proposal, A, undefined, answer);
async function refused(proposal: WatchProposal, code: string, answer?: Answer) {
  const before = everything();
  const applied = await applying(proposal, answer);
  expect(applied).toMatchObject({ ok: false, refusal: { code } });
  expect(everything()).toBe(before);
  return JSON.stringify(applied);
}

describe('a confirmed create_watch', () => {
  it('writes the watch the UI’s own create writes, from the tool’s own proposal', async () => {
    const id = await chat.found({ sticker: 95_000 });
    await chat.call('create_watch', { listing_id: id, target_price: 'ask' });
    const calls = vi.spyOn(chat.watches, 'create');
    const requests = chat.world.requests.length;
    const applied = await applying(undefined, CAD(90_000));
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
      targetPriceStored: true,
      targetPrice: CAD(90_000),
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
    // There was no target to store.
    expect(applied).toMatchObject({ ok: true, targetPriceStored: null, targetPrice: null });
    expect(applied.ok && applied.watch.rules).toMatchObject({
      targetPrice: null,
      dropBasisPoints: 500,
    });
  });

  it('stores no amount given to one that asks for none', async () => {
    const applied = await applying(creating(await chat.found()), CAD(90_000));
    expect(applied).toMatchObject({ targetPriceStored: null, targetPrice: null });
    const { id } = chat.watches.create(A, { input: 'Widget' }).watch;
    const paused = await applying(updating(id, { paused: true }), CAD(90_000));
    expect(paused).toMatchObject({ ok: true, targetPriceStored: null, targetPrice: null });
  });

  it('refuses one that asks and was not answered: a watch there was deleted meanwhile', async () => {
    await refused(creating(await chat.found(), 'ask'), 'watch_changed');
  });

  it('confirmed twice, answers the watch already there, which holds that target', async () => {
    const proposal = creating(await chat.found(), 'ask');
    const first = await applying(proposal, CAD(90_000));
    const lookup = vi.spyOn(chat.watches, 'runLookup');
    const again = await applying(proposal, CAD(90_000));
    expect(lookup).not.toHaveBeenCalled();
    expect(again).toMatchObject({ ok: true, created: false, targetPriceStored: true });
    expect(again.ok && first.ok && again.watch.id === first.watch.id).toBe(true);
    expect(chat.watchRows()).toHaveLength(1);
  });

  it('says the target is stored only when the watch already there holds that very target', async () => {
    const id = await chat.found();
    const stored = async (price: ReturnType<typeof CAD> | null) => {
      const applied = await applying(creating(id, 'ask'), price);
      if (!applied.ok) throw new Error('not applied');
      // What is recorded as held is what the watch holds, never the amount given.
      expect(applied.targetPrice).toEqual(applied.watch.rules.targetPrice);
      return [applied.created, applied.targetPriceStored];
    };
    expect(await stored(CAD(80_000))).toEqual([true, true]);
    expect(await stored(CAD(80_000))).toEqual([false, true]);
    expect(await stored(CAD(80_001))).toEqual([false, false]);
    expect(await stored(null)).toEqual([false, null]);
    const [row] = chat.watchRows();
    // The same figure in another currency is another target; and none held is none stored.
    chat.watches.update(A, row?.id as number, {
      targetPrice: { amountMinor: 80_000, currency: 'USD' },
    });
    expect(await stored(CAD(80_000))).toEqual([false, false]);
    chat.watches.update(A, row?.id as number, { targetPrice: null });
    expect(await stored(CAD(80_000))).toEqual([false, false]);
  });

  it('says so of what it wrote, though the person changes the target during the lookup', async () => {
    const id = await chat.found();
    const { runLookup } = chat.watches;
    vi.spyOn(chat.watches, 'runLookup').mockImplementation(async (watchId, signal) => {
      chat.watches.update(A, watchId, { targetPrice: CAD(70_000) });
      return runLookup(watchId, signal);
    });
    const applied = await applying(creating(id, 'ask'), CAD(80_000));
    expect(applied).toMatchObject({
      created: true,
      targetPriceStored: true,
      targetPrice: CAD(80_000),
    });
  });

  it('refuses once a watch at that address does not track the listing', async () => {
    const id = await chat.found();
    const applied = await chat.apply(creating(id));
    if (!applied.ok) throw new Error('not applied');
    chat.watches.setListingRole(A, applied.watch.id, id, 'exclude');
    await refused(creating(id), 'listing_not_watchable');
  });

  it('refuses while a watch at that address has not looked its listing up', async () => {
    const id = await chat.found();
    chat.watches.create(A, { input: urlOf('shop') });
    await refused(creating(id), 'watch_lookup_pending');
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
    const usd = { amountMinor: 90_000, currency: 'USD' } as const;
    await refused(creating(id, 'ask'), 'currency_mismatch', usd);
    setCurrency(id, 'unknown');
    await refused(creating(id, 'ask'), 'no_currency_yet', CAD(90_000));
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
    const paused = await chat.apply(updating(id, { paused: true }));
    expect(paused).toMatchObject({ ok: true, targetPriceStored: null });
    await chat.apply(updating(id, { paused: false, before: { ...held, paused: true } }));
    const set = await applying(updating(id, { targetPrice: { change: 'ask' } }), CAD(80_000));
    expect(set).toMatchObject({
      ok: true,
      created: false,
      targetPriceStored: true,
      watch: { status: 'active', rules: { targetPrice: CAD(80_000) } },
    });
    const cleared = await chat.apply(
      updating(id, {
        targetPrice: { change: 'clear' },
        before: { ...held, targetPrice: CAD(80_000) },
      }),
    );
    expect(cleared).toMatchObject({ targetPriceStored: null });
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
    const text = await refused(updating(id, { targetPrice: { change: 'ask' } }), 'archived', price);
    expect(text).toContain('an archived watch cannot change');
  });

  it('refuses a target in another currency than the watch has now', async () => {
    const { id, listing } = await watched();
    const target = updating(id, { paused: true, targetPrice: { change: 'ask' } });
    setCurrency(listing, 'USD');
    await refused(target, 'currency_mismatch', CAD(80_000));
    await refused(target, 'watch_changed');
    setCurrency(listing, 'unknown');
    await refused(target, 'no_currency_yet', CAD(80_000));
  });
});

describe('an error once the watch may be written', () => {
  const gone = () => new WatchError('not_found', 'no such watch');

  it('is thrown, never a refusal: a create or an update that cannot read back what it wrote', async () => {
    const id = await chat.found();
    const { create, update } = chat.watches;
    const made = vi.spyOn(chat.watches, 'create').mockImplementation((...args) => {
      create(...args);
      throw gone();
    });
    await expect(chat.apply(creating(id))).rejects.toThrow('may have been written');
    const [row] = chat.watchRows();
    made.mockRestore();
    await chat.watches.runLookup(row?.id as number);
    vi.spyOn(chat.watches, 'update').mockImplementation((...args) => {
      update(...args);
      throw gone();
    });
    const paused = chat.apply(updating(row?.id as number, { paused: true }));
    await expect(paused).rejects.toThrow('may have been written');
    expect(chat.watchRows()).toMatchObject([{ pausedAt: chat.world.clock.iso }]);
  });

  it('nor is one from the read after the lookup', async () => {
    const id = await chat.found();
    const { runLookup } = chat.watches;
    vi.spyOn(chat.watches, 'runLookup').mockImplementation(async (...args) => {
      const due = await runLookup(...args);
      vi.spyOn(chat.watches, 'get').mockImplementation(() => {
        throw gone();
      });
      return due;
    });
    await expect(chat.apply(creating(id))).rejects.toThrow('no such watch');
    expect(chat.watchRows()).toHaveLength(1);
  });
});

describe('a watch changed since the proposal', () => {
  /** A watch, and the proposal the tool itself makes for it. */
  async function proposed(args: Record<string, unknown>) {
    const listing = await chat.found();
    const watch = await chat.apply(creating(listing));
    if (!watch.ok) throw new Error('not applied');
    const { id } = watch.watch;
    const propose = async (more: Record<string, unknown> = {}) => {
      const all = { watch_id: id, status: 'keep', target_price: 'keep', ...args, ...more };
      const { json } = await chat.call('update_watch', all);
      expect(json.status).toBe('awaiting_confirmation');
      return chat.proposals.all.at(-1) as WatchProposal;
    };
    return { id, listing, propose };
  }

  it('a clear does not wipe a target the person set meanwhile', async () => {
    const { id, propose } = await proposed({ target_price: 'clear' });
    const proposal = await propose();
    chat.watches.update(A, id, { targetPrice: CAD(65_000) });
    await refused(proposal, 'watch_changed');
    expect(chat.watches.get(A, id).watch.rules.targetPrice).toEqual(CAD(65_000));
  });

  it('a check by the sweep in between is no change', async () => {
    const { id, listing, propose } = await proposed({ status: 'pause' });
    const proposal = await propose();
    chat.world.clock.ms += 60_000;
    const read = readOf({ title: 'Widget Pro', sticker: 9_100 });
    await checkListing(
      {
        db: chat.db,
        fetcher: noNetwork,
        now: chat.world.clock.now,
        market: () => CA,
        readListing: async () => ({ kind: 'read', read, methods: [], candidates: read.candidates }),
        endpointReaders: [],
        logger: () => {},
      },
      listing,
      { force: true },
    );
    // The sweep did write: the watch took its currency from the read.
    expect(chat.watches.get(A, id).watch.currency).toBe('CAD');
    expect(await chat.apply(proposal)).toMatchObject({ ok: true, watch: { status: 'paused' } });
  });

  it('a pause the person made themselves is a change', async () => {
    const { id, propose } = await proposed({ status: 'pause' });
    const proposal = await propose();
    chat.watches.update(A, id, { paused: true });
    await refused(proposal, 'watch_changed');
  });

  it('so is another drop rule, restock rule or target currency', async () => {
    const { id, propose } = await proposed({ target_price: 'ask' });
    let proposal = await propose();
    chat.watches.update(A, id, { dropBasisPoints: 1_000 });
    await refused(proposal, 'watch_changed');
    proposal = await propose();
    chat.watches.update(A, id, { restock: true });
    await refused(proposal, 'watch_changed');
    chat.watches.update(A, id, { targetPrice: CAD(65_000) });
    proposal = await propose();
    chat.watches.update(A, id, { targetPrice: CAD(70_000) });
    await refused(proposal, 'watch_changed');
    chat.watches.update(A, id, { targetPrice: CAD(65_000) });
    chat.watches.update(A, id, { targetPrice: { amountMinor: 65_000, currency: 'USD' } });
    await refused(proposal, 'watch_changed');
  });

  it('nothing changed: it applies', async () => {
    const { propose } = await proposed({ status: 'pause', target_price: 'clear' });
    expect(await chat.apply(await propose())).toMatchObject({
      ok: true,
      watch: { status: 'paused' },
    });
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
