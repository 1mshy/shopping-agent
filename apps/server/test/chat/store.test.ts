// P2-8b1: what a chat stores. Each case the unit's rulings S1 to S5 name, on a real SQLite file, with
// the races run by two threads with a connection each. The table's own rules (CHECKs, triggers) are
// packages/db's chat.test.ts.
import { Worker } from 'node:worker_threads';
import { RunStoreBusyError } from '@agentic-dasher/agent';
import { openDatabase, schema } from '@agentic-dasher/db';
import type { WatchView } from '@agentic-dasher/shared';
import { eq, sql } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Applied } from '../../src/chat/apply.ts';
import { ProposalsFull, type WatchProposal } from '../../src/chat/proposals.ts';
import {
  APPLYING_MS,
  type ChatStore,
  createChatStore,
  MAX_PENDING_PROPOSALS,
  type MessageRefs,
  PROPOSAL_TTL_MS,
} from '../../src/chat/store.ts';
import { createSqliteRunStore } from '../../src/runs/index.ts';
import { startedRun } from '../runs/harness.ts';
import { A, B, Chat } from './harness.ts';
import type { Race } from './racer.ts';

let chat: Chat;
let store: ChatStore;
/** A conversation of profile A's. */
let talk: number;
beforeEach(() => {
  chat = new Chat();
  store = createChatStore({ db: chat.db, now: chat.world.clock.now });
  talk = store.createConversation(A);
});
afterEach(() => chat.dispose());

const NO_REFS: MessageRefs = { searchRunIds: [], proposalIds: [] };
const watchOn = (listingId: number, profileId = A): WatchProposal => ({
  kind: 'create_watch',
  profileId,
  listingId,
  targetPrice: { amountMinor: 90_000, currency: 'CAD' },
});
const add = (listingId = 1, conversationId = talk, profileId = A) =>
  store.proposalsFor({ profileId, conversationId, runId: null }).add(watchOn(listingId, profileId));
const newRun = (profileId = A) => {
  const runs = createSqliteRunStore({ db: chat.db });
  try {
    return runs.insertRun(startedRun(chat.world.clock.ms, { profileId }));
  } finally {
    runs.close();
  }
};
const later = (ms: number) => {
  chat.world.clock.ms += ms;
};
const DONE: Applied = {
  ok: true,
  created: true,
  targetPriceStored: true,
  watch: { id: 7 } as WatchView,
};
const REFUSED: Applied = {
  ok: false,
  refusal: { code: 'watch_changed', whatTheEngineSaw: 'saw', hint: 'hint' },
};
/** Every chat row, raw. */
const everything = () =>
  JSON.stringify(
    ['chat_conversation', 'chat_message', 'chat_proposal'].map((t) =>
      chat.db.orm.all(sql.raw(`select * from ${t} order by id`)),
    ),
  );
const row = (id: number) =>
  chat.db.orm.select().from(schema.chatProposal).where(eq(schema.chatProposal.id, id)).get();
/** A pending proposal row whose JSON is as given, as a later version of the schema would find it. */
function rawProposal(json: string): number {
  const at = chat.world.clock.ms;
  return chat.db.orm
    .insert(schema.chatProposal)
    .values({
      profileId: A,
      conversationId: talk,
      proposal: JSON.parse(json),
      state: 'pending',
      createdAt: new Date(at).toISOString(),
      expiresAt: new Date(at + PROPOSAL_TTL_MS).toISOString(),
    })
    .returning({ id: schema.chatProposal.id })
    .get().id;
}

/** Runs `fn` while another connection holds the write lock. */
function locked<T>(fn: () => T): T {
  const other = openDatabase(chat.world.tmp.file);
  other.exec('BEGIN IMMEDIATE');
  try {
    return fn();
  } finally {
    other.close();
  }
}

/** Runs the calls at once, each on a thread and a connection of its own. */
async function race(...calls: Race['call'][]): Promise<unknown[][]> {
  const gate = new SharedArrayBuffer(8);
  const flags = new Int32Array(gate);
  const workers = calls.map(
    (call) =>
      new Worker(new URL('./racer.ts', import.meta.url), {
        execArgv: [],
        workerData: {
          file: chat.world.tmp.file,
          now: chat.world.clock.ms,
          gate,
          call,
        } satisfies Race,
      }),
  );
  const answers = workers.map(
    (w) =>
      new Promise<unknown[]>((resolve, reject) => {
        w.once('message', resolve);
        w.once('error', reject);
      }),
  );
  const failed = Promise.race(answers.map((a) => a.then(() => new Promise(() => {}))));
  while (Atomics.load(flags, 0) < calls.length) {
    await Promise.race([new Promise((resolve) => setTimeout(resolve, 2)), failed]);
  }
  Atomics.store(flags, 1, 1);
  Atomics.notify(flags, 1);
  return Promise.all(answers);
}

describe('a conversation belongs to one profile (S1)', () => {
  it('answers another profile’s conversation as one that does not exist, and writes nothing', () => {
    store.appendUser(A, talk, 'mine');
    add();
    const before = everything();
    const NEVER = 987_654;
    for (const [profileId, id] of [
      [B, talk],
      [A, NEVER],
    ] as const) {
      expect(store.appendUser(profileId, id, 'hello')).toBe('not_found');
      const reply = { text: 'x', runId: null, refs: NO_REFS };
      expect(store.appendAssistant(profileId, id, reply)).toBe('not_found');
      expect(store.messages(profileId, id)).toBeNull();
      expect(store.userMessagesOf(profileId, id)).toBeNull();
      expect(store.proposalsOf(profileId, id)).toBeNull();
      expect(store.deleteConversation(profileId, id)).toBe('not_found');
      expect(() => add(1, id, profileId)).toThrow('no such conversation');
    }
    expect(everything()).toBe(before);
  });

  it('answers another profile’s proposal with the same bytes as an id that never existed', () => {
    const id = add();
    const before = everything();
    const answers = (profileId: number, proposalId: number) =>
      JSON.stringify([
        store.proposal(profileId, proposalId),
        store.claim(profileId, proposalId),
        store.dismiss(profileId, proposalId),
        store.finish(profileId, proposalId, DONE),
      ]);
    expect(answers(B, id)).toBe(answers(A, 987_654));
    expect(store.claim(B, id)).toEqual({ claimed: false, state: 'not_found' });
    expect(everything()).toBe(before);
    // Nor when it is past its expiry: another profile's look does not settle it.
    later(PROPOSAL_TTL_MS + 1);
    expect(answers(B, id)).toBe(answers(A, 987_654));
    expect(store.proposalsOf(B, talk)).toBeNull();
    expect(store.deleteConversation(B, talk)).toBe('not_found');
    expect(everything()).toBe(before);
  });

  it('keeps no proposal made for another profile than the conversation’s', () => {
    const proposals = store.proposalsFor({ profileId: A, conversationId: talk, runId: null });
    expect(() => proposals.add(watchOn(1, B))).toThrow('another profile');
    expect(store.proposalsOf(A, talk)).toEqual([]);
  });
});

describe('messages (S2)', () => {
  it('stores what was said, in order, each conversation numbered by itself', () => {
    const other = store.createConversation(A);
    const runId = newRun();
    const proposalId = store
      .proposalsFor({ profileId: A, conversationId: talk, runId })
      .add(watchOn(1));
    const started = chat.search.start({ input: 'Widget Pro', profileId: A, origin: 'chat' });
    if (!started.ok) throw new Error(started.code);
    const refs = { searchRunIds: [started.searchRunId], proposalIds: [proposalId] };
    expect(store.appendUser(A, talk, 'find a widget')).toMatchObject({ seq: 1, author: 'user' });
    later(1_000);
    expect(store.appendUser(A, other, 'elsewhere')).toMatchObject({ seq: 1 });
    expect(store.appendAssistant(A, talk, { text: 'Found one.', runId, refs })).toMatchObject({
      seq: 2,
    });
    expect(store.appendUser(A, talk, 'thanks')).toMatchObject({ seq: 3 });
    expect(store.messages(A, talk)).toMatchObject([
      { seq: 1, author: 'user', text: 'find a widget', runId: null, refs: null },
      {
        seq: 2,
        author: 'assistant',
        text: 'Found one.',
        createdAt: chat.world.clock.iso,
        runId,
        refs,
      },
      { seq: 3, author: 'user', text: 'thanks', runId: null, refs: null },
    ]);
    // What an append answers is the row as it is read back.
    const last = store.appendUser(A, talk, 'bye');
    expect(store.messages(A, talk)?.at(-1)).toEqual(last);
  });

  it('two appends racing get consecutive numbers, never one twice', async () => {
    const texts = (who: string) => Array.from({ length: 40 }, (_, i) => `${who}${i}`);
    await race(
      { kind: 'append', conversationId: talk, texts: texts('a') },
      { kind: 'append', conversationId: talk, texts: texts('b') },
    );
    const stored = store.messages(A, talk) ?? [];
    expect(stored.map((m) => m.seq)).toEqual(Array.from({ length: 80 }, (_, i) => i + 1));
    for (const who of ['a', 'b']) {
      expect(stored.map((m) => m.text).filter((t) => t.startsWith(who))).toEqual(texts(who));
    }
  });

  it('takes 1 to 8,000 characters from the person and at most 16,384 from a run', () => {
    const user = (text: string) => store.appendUser(A, talk, text);
    const assistant = (text: string) =>
      store.appendAssistant(A, talk, { text, runId: null, refs: NO_REFS });
    // Characters, not UTF-16 units.
    for (const ok of ['x', 'x'.repeat(8_000), '🧣'.repeat(8_000)]) {
      expect(user(ok)).toMatchObject({ text: ok });
    }
    for (const ok of ['', 'x'.repeat(16_384), '🧣'.repeat(16_384)]) {
      expect(assistant(ok)).toMatchObject({ text: ok });
    }
    const before = everything();
    for (const bad of ['', 'x'.repeat(8_001), '🧣'.repeat(8_001), 'a\0b']) {
      expect(user(bad)).toBe('invalid_text');
    }
    for (const bad of ['x'.repeat(16_385), 'a\0b']) expect(assistant(bad)).toBe('invalid_text');
    expect(everything()).toBe(before);
  });

  it('refuses refs to what the run did not make: nothing is written', () => {
    const runId = newRun();
    const mine = (r: number | null, conversationId = talk) =>
      store.proposalsFor({ profileId: A, conversationId, runId: r }).add(watchOn(1));
    const search = (profileId: number, origin: 'user' | 'chat') => {
      const s = chat.search.start({ input: 'Widget Pro', profileId, origin });
      if (!s.ok) throw new Error(s.code);
      return s.searchRunId;
    };
    const elsewhere = store.createConversation(A);
    const reply = (refs: Partial<MessageRefs>, r: number | null = runId) =>
      store.appendAssistant(A, talk, { text: 'x', runId: r, refs: { ...NO_REFS, ...refs } });
    const wrong = [
      { proposalIds: [987_654] },
      { proposalIds: [mine(null, elsewhere)] },
      { proposalIds: [mine(newRun())] },
      { searchRunIds: [987_654] },
      { searchRunIds: [search(B, 'chat')] },
      { searchRunIds: [search(A, 'user')] },
    ];
    const before = everything();
    for (const refs of wrong) expect(() => reply(refs), JSON.stringify(refs)).toThrow('refs');
    expect(() => reply({}, 987_654)).toThrow();
    expect(() => reply({}, newRun(B))).toThrow();
    expect(everything()).toBe(before);
    // A proposal kept before its run had a row names no run, and is still that run's.
    expect(reply({ proposalIds: [mine(null), mine(runId)] })).toMatchObject({ seq: 1 });
  });

  it('a stored text cannot be changed, by raw SQL either', () => {
    store.appendUser(A, talk, 'under $900');
    expect(() => chat.db.orm.update(schema.chatMessage).set({ text: 'under $9' }).run()).toThrow(
      expect.objectContaining({
        cause: expect.objectContaining({ message: expect.stringMatching(/append-only/) }),
      }),
    );
    expect(store.userMessagesOf(A, talk)).toEqual(['under $900']);
  });

  it('waits only briefly for the write lock, and says so', () => {
    const other = openDatabase(chat.world.tmp.file);
    other.exec('BEGIN IMMEDIATE');
    try {
      expect(() => store.appendUser(A, talk, 'hi')).toThrow(RunStoreBusyError);
      expect(() => store.claim(A, 1)).toThrow(RunStoreBusyError);
    } finally {
      other.close();
    }
    expect(store.messages(A, talk)).toEqual([]);
  });
});

describe('what the person wrote (S3)', () => {
  it('is the user rows’ texts in order, and never an assistant’s', () => {
    store.appendUser(A, talk, 'watch the widget');
    store.appendAssistant(A, talk, { text: 'Under 900?', runId: null, refs: NO_REFS });
    store.appendUser(A, talk, 'yes, at 850');
    const said = store.userMessagesOf(A, talk);
    expect(said).toEqual(['watch the widget', 'yes, at 850']);
    expect(JSON.stringify(said)).not.toContain('900');
    expect(Object.isFrozen(said)).toBe(true);
    expect(store.userMessagesOf(A, store.createConversation(A))).toEqual([]);
  });

  it('lets a tool propose an amount the person wrote, and not one the assistant did', async () => {
    const listing_id = await chat.found({ sticker: 95_000 });
    store.appendUser(A, talk, 'watch the widget');
    store.appendAssistant(A, talk, { text: 'Under 900?', runId: null, refs: NO_REFS });
    const ask = () => {
      const userMessages = store.userMessagesOf(A, talk) ?? undefined;
      const args = { listing_id, target_price_minor: 90_000 };
      return chat.call('create_watch', args, userMessages && { userMessages });
    };
    expect((await ask()).json.code).toBe('amount_not_stated');
    store.appendUser(A, talk, 'yes, 900');
    expect((await ask()).json.status).toBe('awaiting_confirmation');
  });
});

describe('proposals (S4)', () => {
  const claimed = (id: number) => ({ claimed: true, proposal: watchOn(id) });
  const not = (state: string) => ({ claimed: false, state });

  it('are kept pending for 24 hours, with the run that made them', () => {
    const runId = newRun();
    const id = store.proposalsFor({ profileId: A, conversationId: talk, runId }).add(watchOn(3));
    const kept = {
      id,
      conversationId: talk,
      runId,
      proposal: watchOn(3),
      state: 'pending',
      createdAt: '2026-12-08T10:00:00.000Z',
      expiresAt: '2026-12-09T10:00:00.000Z',
      decidedAt: null,
      outcome: null,
    };
    expect(store.proposal(A, id)).toEqual(kept);
    expect(store.proposalsOf(A, talk)).toEqual([kept]);
  });

  it('claims one once: applying, then applied with its outcome, and never again', () => {
    const id = add(1);
    expect(store.claim(A, id)).toEqual(claimed(1));
    expect(store.claim(A, id)).toEqual(not('applying'));
    expect(store.dismiss(A, id)).toBe('applying');
    later(1_000);
    expect(store.finish(A, id, DONE)).toBe('applied');
    expect(store.claim(A, id)).toEqual(not('applied'));
    expect(store.dismiss(A, id)).toBe('applied');
    expect(store.finish(A, id, REFUSED)).toBe('applied');
    expect(store.proposal(A, id)).toMatchObject({
      state: 'applied',
      decidedAt: chat.world.clock.iso,
      outcome: { watchId: 7, created: true, targetPriceStored: true },
    });
  });

  it('two for one listing, both confirmed, say which of them made the watch', async () => {
    const listingId = await chat.found();
    const proposals = store.proposalsFor({ profileId: A, conversationId: talk, runId: null });
    const confirm = async () => {
      const id = proposals.add({
        kind: 'create_watch',
        profileId: A,
        listingId,
        targetPrice: null,
      });
      const claim = store.claim(A, id);
      if (!claim.claimed) throw new Error(claim.state);
      expect(store.finish(A, id, await chat.apply(claim.proposal))).toBe('applied');
      return store.proposal(A, id)?.outcome;
    };
    expect(await confirm()).toEqual({ watchId: 1, created: true, targetPriceStored: null });
    expect(await confirm()).toEqual({ watchId: 1, created: false, targetPriceStored: null });
    expect(chat.watchRows()).toHaveLength(1);
  });

  it('records a refusal by its code', () => {
    const id = add();
    store.claim(A, id);
    expect(store.finish(A, id, REFUSED)).toBe('refused');
    expect(store.claim(A, id)).toEqual(not('refused'));
    expect(store.proposal(A, id)?.outcome).toEqual({ refusalCode: 'watch_changed' });
  });

  it('two claims of one at once: exactly one gets it', async () => {
    const ids = Array.from({ length: 20 }, (_, i) => add(i + 1));
    const [a, b] = (await race({ kind: 'claim', ids }, { kind: 'claim', ids })) as {
      claimed: boolean;
    }[][];
    for (const [i, id] of ids.entries()) {
      const both = [a?.[i], b?.[i]];
      expect(both, String(id)).toContainEqual(claimed(i + 1));
      expect(both, String(id)).toContainEqual(not('applying'));
    }
  });

  it('answers a dismissed one as dismissed', () => {
    const id = add();
    expect(store.dismiss(A, id)).toBe('dismissed');
    expect(store.claim(A, id)).toEqual(not('dismissed'));
    expect(store.dismiss(A, id)).toBe('dismissed');
    expect(store.finish(A, id, DONE)).toBe('dismissed');
  });

  it('finishes nothing that was not claimed', () => {
    const id = add();
    expect(store.finish(A, id, DONE)).toBe('pending');
    expect(store.proposal(A, id)?.state).toBe('pending');
  });

  it('can be claimed until 24 hours have passed, and is expired after', () => {
    const [last, late, dropped, seen] = [add(1), add(2), add(3), add(4)];
    later(PROPOSAL_TTL_MS);
    expect(store.claim(A, last)).toEqual(claimed(1));
    later(1);
    expect(store.proposal(A, seen)?.state).toBe('expired');
    expect(store.proposalsOf(A, talk)?.map((p) => p.state)).toEqual([
      'applying',
      'expired',
      'expired',
      'expired',
    ]);
    expect(store.claim(A, late)).toEqual(not('expired'));
    expect(row(late)).toMatchObject({ state: 'expired', decidedAt: chat.world.clock.iso });
    expect(store.dismiss(A, dropped)).toBe('expired');
    expect(row(dropped)?.state).toBe('expired');
  });

  it('takes the time a claim gives', () => {
    const id = add();
    expect(store.claim(A, id, chat.world.clock.ms + PROPOSAL_TTL_MS + 1)).toEqual(not('expired'));
  });

  it('reads one whose JSON is no proposal as expired, and never throws', () => {
    const bad = [
      '{"kind":"create_watch"}',
      '{}',
      JSON.stringify({ ...watchOn(1), extra: 1 }),
      // A proposal of another profile's, under this one's row.
      JSON.stringify(watchOn(1, B)),
    ];
    for (const json of bad) {
      const id = rawProposal(json);
      expect(store.proposal(A, id), json).toMatchObject({ state: 'expired', proposal: null });
      expect(row(id), json).toMatchObject({ state: 'expired', decidedAt: chat.world.clock.iso });
      expect(store.proposalsOf(A, talk)?.at(-1)?.state).toBe('expired');
      expect(store.claim(A, id)).toEqual(not('expired'));
      expect(store.dismiss(A, rawProposal(json))).toBe('expired');
    }
  });

  it('keeps a decided one decided, whatever its JSON', () => {
    const id = rawProposal('{"kind":"create_watch"}');
    const at = chat.world.clock.iso;
    const set = (values: object) =>
      chat.db.orm
        .update(schema.chatProposal)
        .set(values)
        .where(eq(schema.chatProposal.id, id))
        .run();
    set({ state: 'applying', claimedAt: at });
    set({ state: 'applied', decidedAt: at, outcome: { watch: 'seven' } });
    expect(store.claim(A, id)).toEqual(not('applied'));
    expect(store.proposal(A, id)).toMatchObject({
      state: 'applied',
      proposal: null,
      outcome: null,
    });
  });

  it('reads one left applying for more than 2 minutes as interrupted, for good', () => {
    const [a, b, c] = [add(1), add(2), add(3)];
    for (const id of [a, b, c]) store.claim(A, id);
    later(APPLYING_MS);
    expect(store.claim(A, a)).toEqual(not('applying'));
    expect(store.finish(A, c, DONE)).toBe('applied');
    later(1_000);
    expect(store.proposal(A, a)?.state).toBe('interrupted');
    expect(store.claim(A, a)).toEqual(not('interrupted'));
    expect(store.claim(A, a)).toEqual(not('interrupted'));
    expect(row(a)).toMatchObject({ state: 'interrupted', decidedAt: chat.world.clock.iso });
    // A confirmation that ends later than that is not recorded.
    expect(store.finish(A, b, DONE)).toBe('interrupted');
    expect(store.proposal(A, b)).toMatchObject({ state: 'interrupted', outcome: null });
    // Long past its 24 hours it is still interrupted, not expired.
    later(PROPOSAL_TTL_MS);
    expect(store.claim(A, a)).toEqual(not('interrupted'));
    expect([APPLYING_MS, PROPOSAL_TTL_MS]).toEqual([120_000, 86_400_000]);
  });

  it('stores an expiry as it is first read, so a clock set back does not undo it', () => {
    const [one, two] = [add(1), add(2)];
    later(PROPOSAL_TTL_MS + 1);
    const read = store.proposal(A, one);
    const decidedAt = chat.world.clock.iso;
    expect(read).toMatchObject({ state: 'expired', decidedAt });
    expect(row(one)).toMatchObject({ state: 'expired', decidedAt });
    // Only what was reported.
    expect(row(two)?.state).toBe('pending');
    expect(store.proposalsOf(A, talk)).toMatchObject([read, { state: 'expired', decidedAt }]);
    expect(row(two)).toMatchObject({ state: 'expired', decidedAt });
    later(-3_600_000);
    expect(store.proposal(A, one)).toEqual(read);
    for (const id of [one, two]) {
      expect(store.claim(A, id)).toEqual(not('expired'));
      expect(store.dismiss(A, id)).toBe('expired');
    }
  });

  it('stores an interruption as it is first read, so a late finish is not recorded', () => {
    const [one, two] = [add(1), add(2)];
    for (const id of [one, two]) store.claim(A, id);
    later(APPLYING_MS + 1);
    const decidedAt = chat.world.clock.iso;
    expect(store.proposal(A, one)).toMatchObject({ state: 'interrupted', decidedAt });
    expect(row(one)).toMatchObject({ state: 'interrupted', decidedAt });
    expect(row(two)?.state).toBe('applying');
    expect(store.proposalsOf(A, talk)?.map((p) => p.state)).toEqual(['interrupted', 'interrupted']);
    expect(row(two)).toMatchObject({ state: 'interrupted', decidedAt });
    later(-APPLYING_MS);
    for (const id of [one, two]) {
      expect(store.finish(A, id, DONE)).toBe('interrupted');
      expect(row(id)).toMatchObject({ state: 'interrupted', outcome: null });
    }
  });

  it('are read while another connection writes, when time has ended none of them', () => {
    const [pending, applying, dismissed] = [add(1), add(2), add(3)];
    store.claim(A, applying);
    store.dismiss(A, dismissed);
    later(APPLYING_MS);
    const before = everything();
    locked(() => {
      expect(store.proposal(A, pending)?.state).toBe('pending');
      expect(store.proposal(A, applying)?.state).toBe('applying');
      expect(store.proposal(A, dismissed)?.state).toBe('dismissed');
      expect(store.proposal(A, 987_654)).toBeNull();
      expect(store.proposalsOf(A, talk)?.map((p) => p.state)).toEqual([
        'pending',
        'applying',
        'dismissed',
      ]);
    });
    expect(everything()).toBe(before);
  });

  it('answer no state that could not be stored: busy, then what it is', () => {
    const id = add();
    later(PROPOSAL_TTL_MS + 1);
    const before = everything();
    locked(() => {
      expect(() => store.proposal(A, id)).toThrow(RunStoreBusyError);
      expect(() => store.proposalsOf(A, talk)).toThrow(RunStoreBusyError);
    });
    expect(everything()).toBe(before);
    expect(store.proposal(A, id)?.state).toBe('expired');
    // Stored, it is read under the lock too.
    locked(() => expect(store.proposalsOf(A, talk)?.[0]?.state).toBe('expired'));
  });

  it('are pending at the very moment they expire, for a read and for a claim', () => {
    const id = add(1);
    later(PROPOSAL_TTL_MS);
    const before = everything();
    expect(row(id)?.expiresAt).toBe(chat.world.clock.iso);
    expect(store.proposal(A, id)?.state).toBe('pending');
    expect(store.proposalsOf(A, talk)?.[0]?.state).toBe('pending');
    expect(everything()).toBe(before);
    expect(store.claim(A, id)).toEqual(claimed(1));
  });

  it('are stored in order of time though the clock was set back', () => {
    const [a, b] = [add(1), add(2)];
    later(-3_600_000);
    expect(store.claim(A, a)).toEqual(claimed(1));
    expect(store.finish(A, a, DONE)).toBe('applied');
    expect(store.dismiss(A, b)).toBe('dismissed');
  });

  it('are decided no earlier than they were claimed, the clock set back in between', () => {
    const [applied, refused] = [add(1), add(2)];
    later(600_000);
    const claimedAt = chat.world.clock.iso;
    for (const id of [applied, refused]) store.claim(A, id);
    later(-60_000);
    expect(store.proposal(A, applied)?.state).toBe('applying');
    expect(store.finish(A, applied, DONE)).toBe('applied');
    expect(store.finish(A, refused, REFUSED)).toBe('refused');
    for (const id of [applied, refused]) {
      expect(row(id)).toMatchObject({ claimedAt, decidedAt: claimedAt });
    }
  });

  describe('claimed with the clock ahead, which was then set back', () => {
    const HOUR = 3_600_000;
    /** The process that claimed them is gone: a new one opens the same database. */
    const restart = () => {
      store = createChatStore({ db: chat.db, now: chat.world.clock.now });
    };
    /** Claimed a while after it was made, so that its claim is dated by the clock. */
    const taken = (n: number) => {
      const id = add(n);
      later(1_000);
      expect(store.claim(A, id)).toEqual(claimed(n));
      return id;
    };

    it('are interrupted for every call after a restart, so that none is stuck', () => {
      const calls: ((id: number) => unknown)[] = [
        (id) => store.proposal(A, id)?.state,
        (id) => store.proposalsOf(A, talk)?.find((p) => p.id === id)?.state,
        (id) => (store.claim(A, id) as { state?: string }).state,
        (id) => store.dismiss(A, id),
      ];
      for (const [i, call] of calls.entries()) {
        const id = taken(i + 1);
        const { claimedAt } = row(id) ?? {};
        later(-HOUR);
        restart();
        expect(call(id), String(i)).toBe('interrupted');
        expect(row(id)).toMatchObject({ state: 'interrupted', claimedAt, decidedAt: claimedAt });
        // For good: neither the clock put right again nor a late finish undoes it.
        later(HOUR);
        expect(store.claim(A, id)).toEqual(not('interrupted'));
        expect(store.finish(A, id, DONE)).toBe('interrupted');
        expect(row(id)?.outcome).toBeNull();
      }
    });

    it('do not keep their conversation once the process that claimed them is gone', () => {
      taken(1);
      later(-HOUR);
      expect(store.deleteConversation(A, talk)).toBe('applying');
      restart();
      expect(store.deleteConversation(A, talk)).toBe('deleted');
    });

    /** Every call but finish that looks at a proposal, by the state it answers. */
    const looks = (id: number) => [
      store.proposal(A, id)?.state,
      store.proposalsOf(A, talk)?.find((p) => p.id === id)?.state,
      (store.claim(A, id) as { state?: string }).state,
      store.dismiss(A, id),
      store.deleteConversation(A, talk),
    ];
    const APPLYING = Array.from({ length: 5 }, () => 'applying');

    it('6a: are being applied for every call while this process holds the claim', () => {
      const id = add(1);
      later(-HOUR);
      expect(store.claim(A, id)).toEqual(claimed(1));
      const before = everything();
      expect(looks(id)).toEqual(APPLYING);
      expect(everything()).toBe(before);
      expect(store.finish(A, id, DONE)).toBe('applied');
      expect(row(id)).toMatchObject({ state: 'applied', outcome: { watchId: 7 } });
      expect(store.deleteConversation(A, talk)).toBe('deleted');
    });

    it('6b: are not held by a process that did not claim them', () => {
      const id = add(1);
      later(-HOUR);
      store.claim(A, id);
      restart();
      expect(store.deleteConversation(A, talk)).toBe('deleted');
    });

    it('are held through a finish that found the database busy, and let go by a release', () => {
      const id = add(1);
      later(-HOUR);
      store.claim(A, id);
      locked(() => expect(() => store.finish(A, id, DONE)).toThrow(RunStoreBusyError));
      expect(looks(id)).toEqual(APPLYING);
      store.release(id);
      expect(store.proposal(A, id)?.state).toBe('interrupted');
    });

    it('are not held by a claim that was refused', () => {
      const id = add(1);
      later(-HOUR);
      const first = store;
      first.claim(A, id);
      restart();
      const second = store;
      later(HOUR);
      expect(second.claim(A, id)).toEqual(not('applying'));
      later(-HOUR);
      expect(second.proposal(A, id)?.state).toBe('interrupted');
    });

    it('6c: held or not, are interrupted 2 minutes after the claim by the clock', () => {
      const id = add(1);
      later(-HOUR);
      store.claim(A, id);
      later(HOUR + APPLYING_MS);
      expect(store.proposal(A, id)?.state).toBe('applying');
      later(1);
      expect(store.proposal(A, id)?.state).toBe('interrupted');
      expect(store.finish(A, id, DONE)).toBe('interrupted');
    });

    it('are still being applied up to 2 minutes back, and finish records the outcome', () => {
      const id = taken(1);
      later(-60_000);
      expect(store.proposal(A, id)?.state).toBe('applying');
      later(60_000 - APPLYING_MS);
      expect(store.proposal(A, id)?.state).toBe('applying');
      expect(store.deleteConversation(A, talk)).toBe('applying');
      expect(store.finish(A, id, DONE)).toBe('applied');
      expect(row(id)?.outcome).toMatchObject({ watchId: 7 });
    });

    it('are recorded by a finish however far back, when nothing read them in between', () => {
      const id = taken(1);
      later(-HOUR);
      expect(store.finish(A, id, DONE)).toBe('applied');
      expect(row(id)).toMatchObject({ state: 'applied', outcome: { watchId: 7 } });
    });

    it('keep the outcome though read in between, when made before the clock was set back', () => {
      const [read, unread] = [add(1), add(2)];
      later(-HOUR);
      for (const id of [read, unread]) {
        store.claim(A, id);
        // The table lets no claim be dated before the proposal was made.
        expect(row(id)?.claimedAt).toBe(row(id)?.createdAt);
      }
      expect(store.finish(A, unread, DONE)).toBe('applied');
      expect(row(unread)?.outcome).toMatchObject({ watchId: 7 });
      expect(store.proposal(A, read)?.state).toBe('applying');
      expect(store.finish(A, read, DONE)).toBe('applied');
      expect(row(read)?.outcome).toMatchObject({ watchId: 7 });
    });
  });

  it('are claimed within their life whatever the clock did: the table takes every claim', () => {
    for (const ms of [0, 1, PROPOSAL_TTL_MS, -1, -PROPOSAL_TTL_MS, -30 * PROPOSAL_TTL_MS]) {
      const id = add(1);
      later(ms);
      expect(store.claim(A, id), String(ms)).toEqual(claimed(1));
      const { createdAt, claimedAt, expiresAt } = row(id) ?? {};
      expect([createdAt, claimedAt, expiresAt], String(ms)).toEqual(
        [createdAt, claimedAt, expiresAt].sort(),
      );
      later(-ms);
    }
  });

  it('are at most 20 pending for a profile, across its conversations', () => {
    expect(MAX_PENDING_PROPOSALS).toBe(20);
    const other = store.createConversation(A);
    const ids = Array.from({ length: 20 }, (_, i) => add(i + 1, i % 2 ? talk : other));
    expect(() => add(21)).toThrow(ProposalsFull);
    // Another profile's are its own.
    expect(add(1, store.createConversation(B), B)).toBeGreaterThan(0);
    store.dismiss(A, ids[0] as number);
    const kept = add(21);
    expect(store.proposal(A, kept)?.state).toBe('pending');
    expect(() => add(22)).toThrow(ProposalsFull);
    // One being applied, or one unreadable, waits for nobody.
    store.claim(A, ids[1] as number);
    rawProposal('{"kind":"create_watch"}');
    expect(add(22)).toBeGreaterThan(kept);
    expect(() => add(23)).toThrow(ProposalsFull);
    // Nor does one that expired: writing the next settles them.
    later(PROPOSAL_TTL_MS + 1);
    const next = add(24);
    expect(store.proposal(A, next)?.state).toBe('pending');
    expect(row(ids[5] as number)?.state).toBe('expired');
  });

  it('are at most 20 pending when two runs add at once', async () => {
    const call = { kind: 'add', conversationId: talk, times: 15 } as const;
    const answers = (await race(call, call)).flat();
    expect(answers.filter((a) => typeof a === 'number')).toHaveLength(20);
    expect(answers.filter((a) => a === 'ProposalsFull')).toHaveLength(10);
  });
});

describe('the cap, through a tool', () => {
  it('answers proposal_limit, not counted toward the run’s own five', async () => {
    const watch = (i: number) => chat.watches.create(A, { input: `Widget ${i}` }).watch.id;
    const counts = { searches: 0, proposals: 0 };
    const proposals = store.proposalsFor({ profileId: A, conversationId: talk, runId: null });
    const pause = (watch_id: number) =>
      chat.call(
        'update_watch',
        { watch_id, status: 'pause', target_price: 'keep', target_price_minor: null },
        { services: { proposals }, counts },
      );
    const ids = Array.from({ length: 19 }, (_, i) => add(i + 1));
    expect((await pause(watch(1))).json.status).toBe('awaiting_confirmation');
    const over = await pause(watch(2));
    expect(over).toMatchObject({ isError: true, json: { code: 'proposal_limit' } });
    expect(counts.proposals).toBe(1);
    expect(chat.errors).toEqual([]);
    store.dismiss(A, ids[0] as number);
    const { json } = await pause(watch(3));
    expect(json.status).toBe('awaiting_confirmation');
    expect(counts.proposals).toBe(2);
    // What was kept is what a confirmation claims.
    expect(store.claim(A, json.proposal_id)).toMatchObject({
      claimed: true,
      proposal: { kind: 'update_watch', profileId: A, paused: true },
    });
  });
});

describe('deleting a conversation (S5)', () => {
  it('takes its messages and proposals, waiting or decided, and nothing else', () => {
    const other = store.createConversation(A);
    store.appendUser(A, other, 'stays');
    add(1, other);
    const kept = JSON.stringify([store.messages(A, other), store.proposalsOf(A, other)]);
    const runId = newRun();
    store.appendUser(A, talk, 'goes');
    const [a, b] = [add(2), add(3)];
    store.claim(A, a);
    store.finish(A, a, DONE);
    store.appendAssistant(A, talk, { text: 'x', runId, refs: { ...NO_REFS, proposalIds: [b] } });
    expect(store.deleteConversation(A, talk)).toBe('deleted');
    expect(store.messages(A, talk)).toBeNull();
    expect(store.claim(A, b)).toEqual({ claimed: false, state: 'not_found' });
    expect(store.finish(A, a, DONE)).toBe('not_found');
    expect(store.deleteConversation(A, talk)).toBe('not_found');
    expect(JSON.stringify([store.messages(A, other), store.proposalsOf(A, other)])).toBe(kept);
    expect(chat.db.orm.select().from(schema.chatMessage).all()).toHaveLength(1);
    expect(chat.db.orm.select().from(schema.chatProposal).all()).toHaveLength(1);
    expect(chat.db.orm.select().from(schema.run).all()).toHaveLength(1);
    // Its ids are not used again.
    expect(store.createConversation(A)).toBeGreaterThan(other);
    expect(add(1, other)).toBeGreaterThan(b);
  });

  it('waits for a proposal that is being applied, so its outcome is recorded', () => {
    store.appendUser(A, talk, 'watch it');
    const [id, other] = [add(1), add(2)];
    store.claim(A, id);
    later(60_000);
    const before = everything();
    expect(store.deleteConversation(A, talk)).toBe('applying');
    expect(everything()).toBe(before);
    expect(store.finish(A, id, DONE)).toBe('applied');
    expect(store.proposal(A, other)?.state).toBe('pending');
    expect(store.deleteConversation(A, talk)).toBe('deleted');
    expect(store.proposal(A, id)).toBeNull();
  });

  it('does not wait for one that was never finished, nor for another conversation’s', () => {
    const elsewhere = store.createConversation(A);
    const id = add(1);
    store.claim(A, id);
    later(APPLYING_MS);
    expect(store.deleteConversation(A, talk)).toBe('applying');
    later(1);
    store.claim(A, add(2, elsewhere));
    // The table refuses to delete a conversation with an `applying` row, so it was stored first.
    expect(store.deleteConversation(A, talk)).toBe('deleted');
    expect(row(id)).toBeUndefined();
    expect(store.deleteConversation(A, elsewhere)).toBe('applying');
  });

  it('stores what time has ended before it answers that one is being applied', () => {
    const [taken, unreadable] = [add(1), rawProposal('{}')];
    store.claim(A, taken);
    expect(store.deleteConversation(A, talk)).toBe('applying');
    expect(row(unreadable)?.state).toBe('expired');
  });

  it('takes all or nothing: when a proposal cannot go, the messages stay', () => {
    store.appendUser(A, talk, 'hi');
    add();
    const before = everything();
    chat.world.exec(`CREATE TEMP TRIGGER no_delete BEFORE DELETE ON main.chat_proposal
      BEGIN SELECT RAISE(ABORT, 'disk'); END`);
    expect(() => store.deleteConversation(A, talk)).toThrow();
    expect(everything()).toBe(before);
  });
});

describe('who started a search (S6)', () => {
  it('is the chat for the tool, and the person otherwise, in the read model too', async () => {
    await chat.found();
    const before = chat.db.orm.select().from(schema.searchRun).all().length;
    let over = false;
    const asked = chat.call('search_products', { query: 'Widget Pro' }).finally(() => {
      over = true;
    });
    while (!over) await chat.world.advance(250);
    const { json } = await asked;
    expect(json.search_id).toBe(before + 1);
    expect(chat.search.get(1)?.origin).toBe('user');
    expect(chat.search.get(json.search_id)?.origin).toBe('chat');
    expect(chat.world.run(json.search_id)?.origin).toBe('chat');
  });

  it('is told from memory when an ended search can be neither stored nor read', async () => {
    const started = chat.search.start({ input: 'Widget Pro', profileId: A, origin: 'chat' });
    if (!started.ok) throw new Error(started.code);
    chat.world.readOnly(true);
    await chat.world.advance(5_000);
    expect(chat.world.run(started.searchRunId)?.status).toBe('running');
    const unreadable = vi.spyOn(chat.db.orm, 'select').mockImplementation(() => {
      throw new Error('disk I/O error');
    });
    try {
      expect(chat.search.get(started.searchRunId)).toMatchObject({
        status: 'completed',
        origin: 'chat',
      });
    } finally {
      unreadable.mockRestore();
      chat.world.readOnly(false);
    }
    await chat.world.finish(started.searchRunId);
  });
});
