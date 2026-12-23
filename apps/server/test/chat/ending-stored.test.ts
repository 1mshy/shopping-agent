// P2-8b2a-f5: a client can tell the app's fixed sentences from the model's words. The named cases of
// the unit's brief, through the run with a scripted model, the store and the read route.
import { openDatabase, schema } from '@agentic-dasher/db';
import { textOf } from '@agentic-dasher/llm';
import type { ChatEnding } from '@agentic-dasher/shared';
import * as shared from '@agentic-dasher/shared';
import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SENTENCES, sentenceFor } from '../../src/chat/sentences.ts';
import { SEC } from '../search/harness.ts';
import { A, B } from './harness.ts';
import { asks, type Call, fails, lastReply, PRICES, says, Talk, throws } from './run-harness.ts';

const NO_REFS = { searchRunIds: [], proposalIds: [] };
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

const stop = () => t.runs.cancel(A, id, t.runs.inProgress(A, id)?.answers ?? 0);
const broken = () => {
  throw new Error('broken');
};
const priced = (usd: number) => {
  const inputNanosPerMTok = usd * 1_000_000_000;
  const outputNanosPerMTok = 5 * inputNanosPerMTok;
  t.prices = { ...PRICES, standard: { ...PRICES.standard, inputNanosPerMTok, outputNanosPerMTok } };
};
const propose = (): Call => {
  const watch_id = t.watches.create(A, { input: 'Widget' }).watch.id;
  const rest = { status: 'pause', target_price: 'keep', target_price_minor: null };
  return ['update_watch', { watch_id, ...rest }];
};

/** What the conversation ends with, stored and as the route answers it. */
async function ended() {
  const stored = t.store.messages(A, id)?.at(-1);
  if (stored?.author !== 'assistant') throw new Error('no reply stored');
  const shown = lastReply(await t.read(id));
  // The two never differ.
  expect(shown.ending).toEqual(stored.ending);
  expect(shown.refs).toEqual(stored.refs);
  return { ending: stored.ending, text: stored.text, refs: stored.refs };
}
/** That it is the app's sentence for this ending, and nothing else. */
async function expectEnded(ending: ChatEnding, refs: object = NO_REFS) {
  const last = await ended();
  expect(last).toEqual({ ending, refs, text: sentenceFor(ending, last.refs) });
}

describe('each fixed ending, through a run', () => {
  const ask = (...steps: Parameters<Talk['ask']>[2][]) => t.ask(id, 'hi', ...steps);
  const WAYS: Record<ChatEnding, () => Promise<unknown>> = {
    no_endpoint: () => {
      t.endpoint = false;
      return ask();
    },
    key_unreadable: () => {
      t.endpoint = 'key_unreadable';
      return ask();
    },
    no_tools: () => {
      t.capabilities = { supportsTools: 'no' };
      return ask();
    },
    too_dear: () => {
      priced(5);
      return ask();
    },
    breaker_open: () => {
      t.breaker.open = true;
      return ask();
    },
    model_failed: () => ask(throws),
    refused: () => ask(says('', { stop: { kind: 'refusal', category: 'x', explanation: null } })),
    no_answer: () => ask(says(' ')),
    figures: () => ask(says('It is nine.')),
    price_touched: async () => {
      const listing_id = await t.found();
      return ask(asks([['get_listing', { listing_id }]]), says(`{price:${listing_id}}K`));
    },
    malformed: () => ask(says('Which size } do you want?')),
    too_many: () => {
      const watch = t.watches.create(A, { input: 'Widget' }).watch.id;
      return ask(asks([['list_watches', {}]]), says(`{watch:${watch}}`.repeat(65)));
    },
    deadline: () =>
      ask((request) => {
        t.world.clock.ms += 80 * SEC;
        return fails('network')(request);
      }, says('')),
    budget: () => {
      const looks = Array.from({ length: 7 }, (_, i) =>
        asks([['get_listing', { listing_id: i + 1 }]]),
      );
      return ask(...looks, says(''));
    },
    cancelled: async () => {
      t.steps.push(t.hangs);
      await t.post(id, 'hi');
      expect(stop()).toBe(true);
      await t.settle();
    },
    server_stopped: async () => {
      t.steps.push(t.hangs);
      await t.post(id, 'hi');
      await t.runs.stop();
    },
    crashed: () => {
      vi.spyOn(t.store, 'userMessagesOf').mockImplementationOnce(broken);
      return ask();
    },
  };

  it.each(Object.keys(WAYS) as ChatEnding[])('%s', async (ending) => {
    await WAYS[ending]();
    await expectEnded(ending);
  });

  it('a first call that failed and is too dear to try again is the model’s failure', async () => {
    priced(1);
    await t.ask(id, 'find me a widget pro', fails('network'));
    expect(t.runRows()[0]?.detail).toEqual({ stopped: 'first_call_failed' });
    await expectEnded('model_failed');
  });

  it('the vocabulary is closed: 17 codes, each with its sentence and a way to it', () => {
    expect(shared.CHAT_ENDINGS).toHaveLength(17);
    const codes = new Set<string>(shared.CHAT_ENDINGS);
    expect(codes).toEqual(new Set(Object.keys(SENTENCES)));
    expect(codes).toEqual(new Set(Object.keys(WAYS)));
  });
});

describe('whose words they are', () => {
  it('a checked reply: the model’s own, with its searches and proposals beside it', async () => {
    await t.ask(id, 'pause it', asks([propose()]), says('Proposed: {proposal:1}.'));
    expect(await ended()).toEqual({
      ending: null,
      text: 'Proposed: {proposal:1}.',
      refs: { searchRunIds: [], proposalIds: [1] },
    });
  });

  it('a model that writes a fixed sentence itself is still the one who said it', async () => {
    await t.ask(id, 'hi', says(SENTENCES.cancelled));
    expect(await ended()).toEqual({ ending: null, text: SENTENCES.cancelled, refs: NO_REFS });
  });

  it('a proposal with no reply, or with one left out: the app’s sentence, beside the card', async () => {
    const [first, second] = [propose(), propose()];
    await t.ask(id, 'pause it', asks([first]), says(' '));
    await expectEnded('no_answer', { searchRunIds: [], proposalIds: [1] });
    await t.ask(id, 'and that', asks([second]), says('It costs nine.'));
    await expectEnded('figures', { searchRunIds: [], proposalIds: [2] });
  });
});

describe('the ending decided last is the one stored', () => {
  it('a cancel over a reply that had arrived, was refused, or could not be stored', async () => {
    for (const text of ['Late answer.', 'It is nine.']) {
      await t.ask(id, 'hi', (request) => {
        expect(stop()).toBe(true);
        return says(text)(request);
      });
      await expectEnded('cancelled');
      vi.spyOn(t.store, 'appendAssistant').mockImplementationOnce(() => {
        expect(stop()).toBe(true);
        return broken();
      });
      await t.ask(id, 'hi', says(text));
      await expectEnded('cancelled');
    }
  });

  it('a cancel over another ending, while its sentence waits for the database', async () => {
    t.endpoint = false;
    const append = t.store.appendAssistant;
    const other = openDatabase(t.world.tmp.file);
    vi.spyOn(t.store, 'appendAssistant').mockImplementationOnce((...args) => {
      other.exec('BEGIN IMMEDIATE');
      return append(...args);
    });
    await t.post(id, 'hi');
    await t.world.advance(2 * SEC);
    expect(stop()).toBe(true);
    other.close();
    await t.settle();
    await expectEnded('cancelled');
  });

  it('a reply that waited for the database and was not stopped is still the model’s', async () => {
    const append = t.store.appendAssistant;
    const other = openDatabase(t.world.tmp.file);
    vi.spyOn(t.store, 'appendAssistant').mockImplementationOnce((...args) => {
      other.exec('BEGIN IMMEDIATE');
      return append(...args);
    });
    t.steps.push(says('Answer.'));
    await t.post(id, 'hi');
    await t.world.advance(2 * SEC);
    other.close();
    await t.settle();
    expect(await ended()).toMatchObject({ ending: null, text: 'Answer.' });
  });

  it('an error as a reply, or another sentence, is stored', async () => {
    for (const text of ['Answer.', 'It is nine.']) {
      vi.spyOn(t.store, 'appendAssistant').mockImplementationOnce(broken);
      await t.ask(id, 'pause it', asks([propose()]), says(text));
      // The plain sentence names nothing, so that nothing in it can fail the same way.
      await expectEnded('crashed');
    }
  });
});

describe('a message that says nothing of its ending', () => {
  /** A row as another version of the app, or a hand, wrote it. */
  function written(refs: object): void {
    const seq = t.texts(id).length + 1;
    const createdAt = new Date(t.world.clock.ms).toISOString();
    t.db.orm
      .insert(schema.chatMessage)
      .values({
        ...{ profileId: A, conversationId: id, seq, createdAt },
        ...{ author: 'assistant', text: SENTENCES.deadline, runId: null, refs },
      })
      .run();
  }
  async function refsAndPins() {
    const listing = await t.found();
    const pins = t.pinsNow(`{price:${listing}}`);
    expect(pins.listings).toHaveLength(1);
    const chat = t.search.start({ input: 'Widget Pro', profileId: A, origin: 'chat' });
    if (!chat.ok) throw new Error(chat.code);
    await t.world.finish(chat.searchRunId);
    return { refs: { searchRunIds: [chat.searchRunId], proposalIds: [] }, pins };
  }

  it('one stored before this was kept is `not_recorded`, though it reads as a sentence', async () => {
    const { refs, pins } = await refsAndPins();
    written(refs);
    expect(await ended()).toMatchObject({ ending: 'not_recorded', refs });
    written({ ...refs, pins });
    expect(await ended()).toMatchObject({ ending: 'not_recorded', refs });
    expect(t.store.messages(A, id)?.at(-1)).toMatchObject({ pins });
    t.store.appendAssistant(A, id, { text: 'Hi.', runId: null, refs });
    expect(await ended()).toMatchObject({ ending: 'not_recorded', refs });
  });

  it('a code this version does not know loses the code only, never the conversation', async () => {
    const { refs, pins } = await refsAndPins();
    const unknown = ['from_a_later_build', 'not_recorded', 'toString', '', 5, true, {}, []];
    for (const ending of unknown) written({ ...refs, pins, ending });
    const view = await t.read(id);
    expect(view.messages).toHaveLength(unknown.length);
    expect(view.messages).toEqual(
      unknown.map(() => expect.objectContaining({ ending: 'not_recorded', refs })),
    );
    expect(t.store.messages(A, id)).toEqual(unknown.map(() => expect.objectContaining({ pins })));
  });

  it('a field of a later build, beside the ones it knows, costs none of them', async () => {
    const { refs, pins } = await refsAndPins();
    for (const later of [1, null, { deep: [1] }, [refs]]) {
      written({ later, ...refs, pins, ending: 'deadline', another: later });
      expect(await ended()).toMatchObject({ ending: 'deadline', refs });
      expect(t.store.messages(A, id)?.at(-1)).toMatchObject({ pins, refs });
    }
    // Nor does it reach a client.
    expect(JSON.stringify(await t.read(id))).not.toMatch(/later|another/);
  });

  it('a bad value of one it knows costs only that one', async () => {
    const { refs, pins } = await refsAndPins();
    const good = { ...refs, pins, ending: 'deadline' };
    written({ ...good, pins: { later: true } });
    expect(await ended()).toMatchObject({ ending: 'deadline', refs });
    expect(t.store.messages(A, id)?.at(-1)).toMatchObject({ pins: null });
    // The two lists of ids are one value: they are read together or not at all.
    for (const bad of [{ searchRunIds: ['1'] }, { proposalIds: 1 }, { searchRunIds: undefined }]) {
      written({ ...good, ...bad });
      expect(await ended()).toMatchObject({ ending: 'deadline', refs: NO_REFS });
      expect(t.store.messages(A, id)?.at(-1)).toMatchObject({ pins });
    }
  });

  it('is in the row beside the pins, and in no request to the model', async () => {
    await t.ask(id, 'hi', says('Hi.'));
    await t.ask(id, 'price?', says('It is nine.'));
    await t.ask(id, 'and?', says('Yes.'));
    const rows = t.db.orm
      .select()
      .from(schema.chatMessage)
      .where(eq(schema.chatMessage.author, 'assistant'))
      .all();
    const pins = { listings: [], headlines: [] };
    expect(rows.map((r) => r.refs)).toEqual([
      { ...NO_REFS, pins, ending: null },
      { ...NO_REFS, pins, ending: 'figures' },
      { ...NO_REFS, pins, ending: null },
    ]);
    // The model is sent each earlier message as it is stored, with no code or word beside it.
    const sent = (t.requests.at(-1)?.messages ?? []).flatMap((m) =>
      m.role === 'assistant' ? [textOf(m.content)] : [],
    );
    expect(sent).toEqual(['Hi.', SENTENCES.figures]);
    expect(JSON.stringify(t.requests)).not.toMatch(/ending|not_recorded/);
  });
});

describe('a message sent while an answer is running', () => {
  const send = async (where: number, profileId = A) => {
    const res = await t.request('POST', `/${where}/messages`, { text: 'more' }, profileId);
    return [res.status, await res.json()];
  };
  const refused = (conversationId: number) => [
    409,
    { error: { code: 'answering', message: expect.any(String), conversationId } },
  ];

  it('is refused with the conversation being answered, wherever it was sent', async () => {
    const other = await t.open();
    t.steps.push(t.hangs);
    await t.post(id, 'hi');
    for (const where of [id, other, 999]) expect(await send(where)).toEqual(refused(id));
    stop();
    await t.settle();
  });

  it('never names another profile’s: each is told of its own', async () => {
    const theirs = await t.open(B);
    t.steps.push(t.hangs, t.hangs);
    await t.post(id, 'hi');
    // Mine is running: that is nothing to them.
    expect((await send(theirs, B))[0]).toBe(201);
    for (const where of [theirs, id]) {
      expect(await send(where, B)).toEqual(refused(theirs));
      expect(await send(where, A)).toEqual(refused(id));
    }
    stop();
    t.runs.cancel(B, theirs, t.runs.inProgress(B, theirs)?.answers ?? 0);
    await t.settle();
    await t.settle(B);
  });

  it('may name one just deleted, whose answer is still ending: it reads 404', async () => {
    const other = await t.open();
    t.steps.push(t.hangs);
    await t.post(id, 'hi');
    expect(t.store.deleteConversation(A, id)).toBe('deleted');
    expect(await send(other)).toEqual(refused(id));
    expect((await t.request('GET', `/${id}`)).status).toBe(404);
    stop();
    await t.settle();
    expect(t.texts(other)).toEqual([]);
  });

  it('is told apart by its code from a server that is busy or stopping', async () => {
    const busy = [503, { error: { code: 'busy', message: expect.any(String) } }];
    const other = openDatabase(t.world.tmp.file);
    other.exec('BEGIN IMMEDIATE');
    expect(await send(id)).toEqual(busy);
    other.close();
    await t.runs.stop();
    expect(await send(id)).toEqual(busy);
    expect(shared.CONVERSATION_ERROR_CODES).toContain('answering');
  });
});
