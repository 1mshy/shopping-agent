// P2-8b2b-f3: the person types the target price on the card. The unit's named cases, from the tool's
// own call through the real store and the confirm route to the watch as it is stored.
import { schema } from '@agentic-dasher/db';
import { ChatProposalAnswer, ChatProposalCard, type Money } from '@agentic-dasher/shared';
import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { WatchProposal } from '../../src/chat/proposals.ts';
import { createChatRoutes } from '../../src/chat/routes.ts';
import { type ChatStore, createChatStore, PROPOSAL_TTL_MS } from '../../src/chat/store.ts';
import { A, Chat, NO_CURRENCY, urlOf } from './harness.ts';

const CAD = (amountMinor: number): Money => ({ amountMinor, currency: 'CAD' });
const USD = (amountMinor: number): Money => ({ amountMinor, currency: 'USD' });

let chat: Chat;
let store: ChatStore;
let talk: number;
let app: ReturnType<typeof createChatRoutes>;
beforeEach(() => {
  chat = new Chat();
  store = createChatStore({ db: chat.db, now: chat.world.clock.now });
  talk = store.createConversation(A);
  app = createChatRoutes({ db: chat.db, chat: store, watches: chat.watches });
});
afterEach(() => {
  vi.restoreAllMocks();
  chat.dispose();
});

const proposals = () => store.proposalsFor({ profileId: A, conversationId: talk, runId: null });
const tool = (name: string, args: Record<string, unknown>, ...userMessages: string[]) =>
  chat.call(name, args, { services: { proposals: proposals() }, userMessages });
/** What the tool itself proposes, kept by the real store. */
async function proposed(name: string, args: Record<string, unknown>, ...said: string[]) {
  const { json, text } = await tool(name, args, ...said);
  expect(json.status, JSON.stringify(json)).toBe('awaiting_confirmation');
  return { id: json.proposal_id as number, json, text };
}
const create = async (listing_id: number, target_price: 'none' | 'ask' = 'ask') =>
  (await proposed('create_watch', { listing_id, target_price })).id;
const update = async (watch_id: number, patch: Record<string, unknown> = {}) =>
  (await proposed('update_watch', { watch_id, status: 'keep', target_price: 'ask', ...patch })).id;

/** A pending row as an older version stored it. */
function stored(proposal: object): number {
  const at = chat.world.clock.ms;
  return chat.db.orm
    .insert(schema.chatProposal)
    .values({
      profileId: A,
      conversationId: talk,
      proposal,
      state: 'pending',
      createdAt: new Date(at).toISOString(),
      expiresAt: new Date(at + PROPOSAL_TTL_MS).toISOString(),
    })
    .returning({ id: schema.chatProposal.id })
    .get().id;
}

const post = async (id: number, body: unknown, verb = 'confirm') => {
  const res = await app.request(`/chat/proposals/${id}/${verb}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  const json = (await res.json()) as { result?: string; error?: { code: string } };
  return { status: res.status, json };
};
async function confirm(id: number, body: unknown = {}) {
  const { status, json } = await post(id, body);
  expect(status, JSON.stringify(json)).toBe(200);
  return ChatProposalAnswer.parse(json);
}
async function card(id: number) {
  const res = await app.request(`/chat/proposals/${id}`);
  expect(res.status).toBe(200);
  return ChatProposalCard.parse(await res.json());
}
const everything = () =>
  JSON.stringify([
    chat.watchRows(),
    chat.db.orm.select().from(schema.watchListing).all(),
    chat.db.orm.select().from(schema.listing).all(),
    chat.db.orm.select().from(schema.chatProposal).all(),
  ]);
/** Refused before the claim: nothing written, the suggestion as it was. */
async function notTaken(id: number, body: unknown) {
  const before = everything();
  const { status, json } = await post(id, body);
  expect([status, json.error?.code], JSON.stringify(body)).toEqual([400, 'invalid']);
  expect(everything()).toBe(before);
  expect(store.proposal(A, id)).toMatchObject({ state: 'pending', outcome: null });
}
const setListing = (id: number, set: Partial<typeof schema.listing.$inferInsert>) =>
  chat.db.orm.update(schema.listing).set(set).where(eq(schema.listing.id, id)).run();
async function watched(): Promise<{ id: number; listing: number }> {
  const listing = await chat.found();
  const { id } = chat.watches.create(A, { input: urlOf('shop') }).watch;
  await chat.watches.runLookup(id);
  return { id, listing };
}
const rules = (watchId = 1) => chat.watches.get(A, watchId).watch.rules;

describe('the model passes no amount', () => {
  it('“the 900 W model”: 900 is in no result, no row, no card and no watch', async () => {
    const listing_id = await chat.found();
    const said = 'find me the 900 W model, and watch it';
    const { id, text } = await proposed('create_watch', { listing_id, target_price: 'ask' }, said);
    const row = JSON.stringify(store.proposal(A, id)?.proposal);
    for (const shown of [text, row, JSON.stringify((await card(id)).change)]) {
      expect(shown).not.toMatch(/900/);
    }
    await notTaken(id, {});
    expect((await confirm(id, { targetPrice: null })).applied).toMatchObject({
      created: true,
      targetPriceStored: null,
      target: { price: null },
    });
    expect(rules()).toEqual({ targetPrice: null, dropBasisPoints: 500, restock: false });
  });

  it('… and CA$900.00 is stored only when the person typed it', async () => {
    const id = await create(await chat.found());
    expect((await confirm(id, { targetPrice: CAD(90_000) })).applied).toEqual({
      watchId: 1,
      created: true,
      targetPriceStored: true,
      target: { price: CAD(90_000) },
    });
    expect(rules()).toEqual({ targetPrice: CAD(90_000), dropBasisPoints: null, restock: false });
  });

  it('“under 900 USD” in a CAD market: asked in the listing’s currency, with no amount', async () => {
    const listing_id = await chat.found();
    const said = 'watch it, under 900 USD please';
    const { id, json } = await proposed('create_watch', { listing_id, target_price: 'ask' }, said);
    expect(json.would_store.target_price).toEqual({ asked_on_screen: true, currency: 'CAD' });
    const { change } = await card(id);
    expect(change).toMatchObject({ targetPrice: 'ask', asks: { currency: 'CAD' } });
    expect(JSON.stringify(change)).not.toMatch(/900|USD/);
    await notTaken(id, { targetPrice: USD(90_000) });
  });

  it('a call that still sends one is refused by the schema, and proposes nothing', async () => {
    const { id: watch_id } = await watched();
    const listing_id = await chat.found({}, { url: urlOf('b') });
    const keep = { watch_id, status: 'keep' };
    for (const [name, args] of [
      ['create_watch', { listing_id, target_price_minor: 90_000 }],
      ['create_watch', { listing_id, target_price: 'ask', target_price_minor: 90_000 }],
      ['create_watch', { listing_id, target_price: 90_000 }],
      ['update_watch', { ...keep, target_price: 'set', target_price_minor: 90_000 }],
      ['update_watch', { ...keep, target_price: 'ask', target_price_minor: 90_000 }],
    ] as const) {
      const { json } = await tool(name, args, 'under 900');
      expect(json).toMatchObject({ code: 'invalid_arguments', unrun: true });
      // What the model can act on: the argument that is wrong, by its name.
      expect(json.whatTheEngineSaw).toMatch(/target_price/);
    }
    expect(store.proposalsOf(A, talk)).toEqual([]);
  });

  it('a target is asked for only where its currency is known', async () => {
    const bare = await chat.found(NO_CURRENCY);
    const ask = (listing_id: number) =>
      tool('create_watch', { listing_id, target_price: 'ask' }, 'under 900');
    expect((await ask(bare)).json.code).toBe('no_currency_yet');
    const moved = await chat.found({}, { url: urlOf('moved') });
    setListing(moved, { currency: 'USD' });
    expect((await ask(moved)).json.code).toBe('currency_mismatch');
    expect(store.proposalsOf(A, talk)).toEqual([]);
  });

  it('of a listing already watched none is asked, whatever is known of its currency', async () => {
    const { id: watch, listing } = await watched();
    setListing(listing, { currency: 'unknown' });
    const { json } = await tool('create_watch', { listing_id: listing, target_price: 'ask' });
    expect(json).toMatchObject({ already_watched: true, watch: { watch_id: watch } });
    expect(json).not.toHaveProperty('target_price_stored');
    expect(store.proposalsOf(A, talk)).toEqual([]);
  });
});

describe('a suggestion stored before, holding an amount', () => {
  const old = (listingId: number, targetPrice: Money = CAD(90_000)) =>
    stored({ kind: 'create_watch', profileId: A, listingId, targetPrice });

  it('asks, empty; {} is a 400 that leaves it; what is typed is what is stored', async () => {
    const id = old(await chat.found());
    const shown = await card(id);
    expect(shown).toMatchObject({
      state: 'pending',
      wouldRefuse: null,
      change: { targetPrice: 'ask', wouldStore: { targetPrice: null }, asks: { currency: 'CAD' } },
    });
    expect(JSON.stringify(shown.change)).not.toMatch(/900/);
    await notTaken(id, {});
    expect((await confirm(id, { targetPrice: CAD(85_000) })).applied?.target).toEqual({
      price: CAD(85_000),
    });
    expect(rules().targetPrice).toEqual(CAD(85_000));
  });

  it('so is one of an update, and an amount no version would take now', async () => {
    const { id: watch, listing } = await watched();
    const before = { paused: false, targetPrice: null, dropBasisPoints: 500, restock: false };
    const base = { kind: 'update_watch', profileId: A, watchId: watch, paused: null };
    const id = stored({
      ...base,
      targetPrice: { change: 'set', price: CAD(90_000) },
      before: { ...before, listingIds: [listing] },
    });
    expect((await card(id)).change).toMatchObject({
      suggested: { paused: null, targetPrice: 'ask' },
      asks: { currency: 'CAD' },
    });
    await notTaken(id, {});
    await confirm(id, { targetPrice: null });
    expect(rules(watch)).toMatchObject({ targetPrice: null, dropBasisPoints: 500 });
    const zero = old(await chat.found({}, { url: urlOf('b') }), CAD(0));
    expect((await card(zero)).wouldRefuse).toBeNull();
  });

  it('one that was applied says that it was done, and names no amount', async () => {
    const id = stored({
      kind: 'update_watch',
      profileId: A,
      watchId: 1,
      paused: null,
      targetPrice: { change: 'set', price: CAD(90_000) },
      before: { paused: false, targetPrice: null, dropBasisPoints: 500, restock: false },
    });
    store.claim(A, id);
    const decidedAt = chat.world.clock.iso;
    const outcome = { watchId: 1, created: false, targetPriceStored: true };
    chat.db.orm.update(schema.chatProposal).set({ state: 'applied', decidedAt, outcome }).run();
    expect(await card(id)).toMatchObject({
      message: 'This was done.',
      applied: { ...outcome, target: null },
    });
  });

  it('nothing that holds an amount is kept any more', async () => {
    const listingId = await chat.found();
    const id = proposals().add({
      kind: 'create_watch',
      profileId: A,
      listingId,
      targetPrice: CAD(90_000),
    } as unknown as WatchProposal);
    const { proposal } = chat.db.orm
      .select()
      .from(schema.chatProposal)
      .where(eq(schema.chatProposal.id, id))
      .get() as { proposal: unknown };
    expect(proposal).toEqual({ kind: 'create_watch', profileId: A, listingId, targetPrice: 'ask' });
  });
});

describe('what the door takes before the claim', () => {
  const WRONG = [
    CAD(0),
    CAD(-1),
    CAD(850.5),
    { amountMinor: '85000', currency: 'CAD' },
    { amountMinor: 2 ** 53, currency: 'CAD' },
    { amountMinor: 85_000 },
    { amountMinor: 85_000, currency: 'unknown' },
    { amountMinor: 85_000, currency: 'cad' },
    { ...CAD(85_000), note: 'x' },
    USD(85_000),
    85_000,
    '850',
    'ask',
  ];

  it('no amount of another currency, none of zero or less, none that is not whole', async () => {
    const { id: watch } = await watched();
    const made = await create(await chat.found({}, { url: urlOf('b') }));
    const change = await update(watch);
    const claims = vi.spyOn(store, 'claim');
    for (const id of [made, change]) {
      for (const targetPrice of WRONG) await notTaken(id, { targetPrice });
      await notTaken(id, {});
      await notTaken(id, { targetPrice: null, id });
    }
    expect(claims).not.toHaveBeenCalled();
    // Still confirmable.
    expect((await confirm(change, { targetPrice: CAD(1) })).result).toBe('applied');
    expect(rules(watch).targetPrice).toEqual(CAD(1));
  });

  it('no answer to a question the card did not ask: 400, nothing stored, not used up', async () => {
    const { id: watch, listing } = await watched();
    const fresh = await chat.found({}, { url: urlOf('b') });
    const asked = await create(await chat.found({}, { url: urlOf('c') }));
    const ids = [
      await create(fresh, 'none'),
      await update(watch, { status: 'pause', target_price: 'keep' }),
      await update(watch, { target_price: 'clear' }),
      // Watched since it was suggested: no target is asked for any more.
      stored({ kind: 'create_watch', profileId: A, listingId: listing, targetPrice: 'ask' }),
    ];
    for (const id of ids) {
      expect((await card(id)).change).toMatchObject({ asks: null });
      await notTaken(id, { targetPrice: CAD(85_000) });
      await notTaken(id, { targetPrice: null });
    }
    await notTaken(asked, {});
    const last = ids.at(-1) as number;
    expect(await confirm(last)).toMatchObject({
      applied: { watchId: watch, created: false, targetPriceStored: null, target: { price: null } },
      message: 'You already watch this. It was left as it was.',
    });
  });

  it('nor of a suggestion about a listing or a watch that is gone: the card says why', async () => {
    const NEVER = 999;
    const before = { paused: false, targetPrice: null, dropBasisPoints: 500, restock: false };
    const base = { kind: 'update_watch', profileId: A, watchId: NEVER, paused: true };
    for (const id of [
      stored({ kind: 'create_watch', profileId: A, listingId: NEVER, targetPrice: 'ask' }),
      stored({ ...base, targetPrice: { change: 'ask' }, before }),
    ]) {
      await notTaken(id, {});
      await notTaken(id, { targetPrice: CAD(85_000) });
      expect(await card(id)).toMatchObject({
        wouldRefuse: 'not_found',
        change: { asks: null, wouldStore: null },
      });
    }
  });

  it('a dismissal takes no amount, and needs none', async () => {
    const id = await create(await chat.found());
    expect((await post(id, { targetPrice: null }, 'dismiss')).status).toBe(400);
    expect((await post(id, {}, 'dismiss')).json).toMatchObject({ result: 'dismissed' });
  });

  it('an amount where no currency is known now is not taken; the card says why', async () => {
    const listing = await chat.found();
    const id = await create(listing);
    setListing(listing, { currency: 'unknown' });
    await notTaken(id, { targetPrice: CAD(85_000) });
    expect(await card(id)).toMatchObject({
      wouldRefuse: 'no_currency_yet',
      change: { targetPrice: 'ask', asks: null, wouldStore: null },
    });
    setListing(listing, { currency: 'CAD' });
    expect((await confirm(id, { targetPrice: CAD(85_000) })).result).toBe('applied');
  });

  it('the listing is priced in another currency since: asked in that one', async () => {
    const { id: watch, listing } = await watched();
    const id = await update(watch);
    setListing(listing, { currency: 'USD' });
    expect((await card(id)).change).toMatchObject({ asks: { currency: 'USD' } });
    await notTaken(id, { targetPrice: CAD(85_000) });
    await confirm(id, { targetPrice: USD(85_000) });
    expect(rules(watch).targetPrice).toEqual(USD(85_000));
  });
});

describe('the other choice', () => {
  it('on an update keeps the present target, and the pause beside it applies', async () => {
    const { id: watch } = await watched();
    chat.watches.update(A, watch, { targetPrice: CAD(70_000) });
    const id = await update(watch, { status: 'pause' });
    expect((await card(id)).change).toMatchObject({
      wouldStore: { paused: true, targetPrice: CAD(70_000) },
      asks: { currency: 'CAD', holds: { paused: true } },
    });
    const write = vi.spyOn(chat.watches, 'update');
    expect(await confirm(id, { targetPrice: null })).toMatchObject({
      message: 'The watch was changed.',
      applied: { targetPriceStored: null, target: { price: CAD(70_000) } },
    });
    expect(write.mock.calls).toEqual([[A, watch, { paused: true }]]);
    expect(chat.watches.get(A, watch).watch).toMatchObject({
      status: 'paused',
      rules: { targetPrice: CAD(70_000) },
    });
  });

  it('and an amount leaves the drop rule of a watch as it is', async () => {
    const { id: watch } = await watched();
    const id = await update(watch);
    expect((await card(id)).change).toMatchObject({
      wouldStore: { targetPrice: null, dropBasisPoints: 500 },
      asks: { currency: 'CAD', holds: { paused: false, dropBasisPoints: 500, restock: false } },
    });
  });

  it('with an amount instead, both apply', async () => {
    const { id: watch } = await watched();
    const id = await update(watch, { status: 'pause' });
    await confirm(id, { targetPrice: CAD(65_000) });
    expect(chat.watches.get(A, watch).watch).toMatchObject({
      status: 'paused',
      rules: { targetPrice: CAD(65_000), dropBasisPoints: 500 },
    });
  });

  it('says that nothing changed where nothing did', async () => {
    const { id: watch } = await watched();
    chat.watches.update(A, watch, { targetPrice: CAD(70_000) });
    const SAME = 'The watch was already set this way.';
    for (const [targetPrice, message] of [
      [null, SAME],
      [CAD(70_000), SAME],
      [CAD(70_001), 'The watch was changed.'],
    ] as const) {
      const id = await update(watch);
      expect((await confirm(id, { targetPrice })).message).toBe(message);
      expect((await card(id)).message).toBe(message);
    }
  });
});

describe('the card is true of what confirming then stores', () => {
  it('with an amount and without one, on a new watch and on every kind of rule', async () => {
    const holds = async (id: number, amount: Money | null) => {
      const { change } = await card(id);
      const { asks, wouldStore } = change ?? {};
      if (!asks || !wouldStore) throw new Error('nothing is asked');
      return amount === null ? wouldStore : { ...asks.holds, targetPrice: amount };
    };
    const now = (watchId: number) => {
      const { status, rules: r } = chat.watches.get(A, watchId).watch;
      return { paused: status === 'paused', ...r };
    };
    for (const [i, amount] of [null, CAD(85_000)].entries()) {
      const made = await create(await chat.found({}, { url: urlOf(`new${i}`) }));
      const said = await holds(made, amount);
      const { applied } = await confirm(made, { targetPrice: amount });
      expect(now(applied?.watchId as number)).toEqual(said);
      expect(applied?.target).toEqual({ price: amount });
    }
    const { id: watch } = await watched();
    for (const rule of [
      { targetPrice: null, dropBasisPoints: 500, restock: false },
      { targetPrice: CAD(70_000), dropBasisPoints: null, restock: false },
      { targetPrice: CAD(70_000), dropBasisPoints: 900, restock: true },
      { targetPrice: null, dropBasisPoints: null, restock: true },
    ]) {
      for (const status of ['keep', 'pause', 'resume']) {
        for (const amount of [null, CAD(85_000)]) {
          chat.watches.update(A, watch, { paused: false, ...rule });
          const id = await update(watch, { status });
          const said = await holds(id, amount);
          expect(await confirm(id, { targetPrice: amount })).toMatchObject({ result: 'applied' });
          expect(now(watch), JSON.stringify([rule, status, amount])).toEqual(said);
        }
      }
    }
  });
});

describe('two tabs, and a write that fails', () => {
  it('one amount wins; the other tab is told what was stored', async () => {
    const id = await create(await chat.found());
    const both = await Promise.all([
      confirm(id, { targetPrice: CAD(80_000) }),
      confirm(id, { targetPrice: CAD(85_000) }),
    ]);
    expect(both.map((b) => b.result)).toEqual(['applied', 'applying']);
    expect(rules().targetPrice).toEqual(CAD(80_000));
    const target = { price: CAD(80_000) };
    expect((await card(id)).applied).toMatchObject({ target });
    // Whatever a late one sends, it hears the same: another amount, none, another currency.
    for (const body of [{ targetPrice: CAD(85_000) }, {}, { targetPrice: USD(1) }]) {
      expect(await confirm(id, body)).toMatchObject({ result: 'applied', applied: { target } });
    }
    expect(chat.watchRows()).toHaveLength(1);
  });

  it('reads what is asked, claims and writes in one tick', async () => {
    const id = await create(await chat.found());
    const order: string[] = [];
    const { proposal, claim } = store;
    vi.spyOn(store, 'proposal').mockImplementationOnce((...args) => {
      queueMicrotask(() => order.push('microtask'));
      order.push('read');
      return proposal(...args);
    });
    vi.spyOn(store, 'claim').mockImplementation((...args) => {
      order.push('claim');
      return claim(...args);
    });
    const { create: write } = chat.watches;
    vi.spyOn(chat.watches, 'create').mockImplementation((...args) => {
      order.push('write');
      return write(...args);
    });
    await confirm(id, { targetPrice: CAD(80_000) });
    expect(order).toEqual(['read', 'claim', 'write', 'microtask']);
  });

  /** As another process on the same file could: a write after the route read what is asked. */
  const meanwhile = (write: () => void) => {
    const { claim } = store;
    vi.spyOn(store, 'claim').mockImplementationOnce((...args) => {
      write();
      return claim(...args);
    });
  };

  it('a watch made there by another process meanwhile keeps its target, and the person is told', async () => {
    const id = await create(await chat.found());
    meanwhile(() => {
      const made = chat.watches.create(A, { input: urlOf('shop'), targetPrice: CAD(70_000) }).watch;
      const [listing] = chat.db.orm.select().from(schema.listing).all();
      chat.db.orm
        .insert(schema.watchListing)
        .values({
          profileId: A,
          watchId: made.id,
          listingId: listing?.id as number,
          role: 'tracked',
          addedBy: 'user',
        })
        .run();
    });
    const answer = await confirm(id, { targetPrice: CAD(85_000) });
    expect(answer).toMatchObject({
      applied: { created: false, targetPriceStored: false, target: { price: CAD(70_000) } },
      message:
        'You already watch this. Its settings were kept, and the target price was not stored.',
    });
    expect(await card(id)).toMatchObject({ message: answer.message, applied: answer.applied });
    expect(rules().targetPrice).toEqual(CAD(70_000));
  });

  it('a watch deleted there meanwhile leaves the question unanswered: refused, none made', async () => {
    const { id: watch, listing } = await watched();
    const id = stored({
      kind: 'create_watch',
      profileId: A,
      listingId: listing,
      targetPrice: 'ask',
    });
    meanwhile(() => chat.watches.archive(A, watch));
    expect(await confirm(id)).toMatchObject({ result: 'refused', refusalCode: 'watch_changed' });
    expect(chat.watchRows()).toHaveLength(1);
  });

  it('a listing that changed currency meanwhile: the amount is refused, not relabelled', async () => {
    const { id: watch, listing } = await watched();
    const id = await update(watch);
    meanwhile(() => setListing(listing, { currency: 'USD' }));
    expect(await confirm(id, { targetPrice: CAD(85_000) })).toMatchObject({
      result: 'refused',
      refusalCode: 'currency_mismatch',
      applied: null,
    });
    expect(rules(watch).targetPrice).toBeNull();
  });

  it('a write that failed is unknown, one that was refused is refused: neither names an amount', async () => {
    const listing = await chat.found();
    const [failed, refused] = [await create(listing), await create(listing)];
    const write = vi.spyOn(chat.watches, 'create').mockImplementation(() => {
      throw new Error('disk');
    });
    expect(await confirm(failed, { targetPrice: CAD(85_000) })).toMatchObject({
      result: 'outcome_unknown',
      applied: null,
    });
    expect(store.proposal(A, failed)).toMatchObject({ state: 'applying', outcome: null });
    write.mockRestore();
    chat.market = null;
    expect(await confirm(refused, { targetPrice: CAD(85_000) })).toMatchObject({
      result: 'refused',
      refusalCode: 'market_not_set',
      applied: null,
    });
    expect(store.proposal(A, refused)?.outcome).toEqual({ refusalCode: 'market_not_set' });
    expect(chat.watchRows()).toEqual([]);
  });
});
