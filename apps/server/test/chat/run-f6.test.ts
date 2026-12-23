// P2-8b2a-f6: what the reviews of PRs 105 and 112 found untested or open in a chat run. Through the
// run with a scripted model, the stores and the read route.
import { RunStoreBusyError } from '@agentic-dasher/agent';
import { createReplay, ReplayUnavailableError } from '@agentic-dasher/agent/testing';
import { openDatabase } from '@agentic-dasher/db';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SENTENCES } from '../../src/chat/sentences.ts';
import { showsNothing } from '../../src/chat/visible.ts';
import { SEC } from '../search/harness.ts';
import { A } from './harness.ts';
import { asks, fails, lastReply, PRICES, type Step, says, Talk } from './run-harness.ts';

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

const REPLY = 'Answer.';
const FIGURE = 'It is nine.';
/** The message a conversation ends with, and the detail of the newest run's row. */
function ended(where = id) {
  const last = t.store.messages(A, where)?.at(-1);
  if (last?.author !== 'assistant') throw new Error('no reply stored');
  return { ending: last.ending, text: last.text };
}
const row = () => t.runRows().at(-1);
const look = (listing_id: number) => asks([['get_listing', { listing_id }]]);
const stop = () => t.runs.cancel(A, id, t.runs.inProgress(A, id)?.answers ?? 0);

/** Has the first try to store a message meet a database another connection holds; frees it. */
function lockAtStore(): () => void {
  const other = openDatabase(t.world.tmp.file);
  const append = t.store.appendAssistant;
  vi.spyOn(t.store, 'appendAssistant').mockImplementationOnce((...args) => {
    other.exec('BEGIN IMMEDIATE');
    return append(...args);
  });
  return () => other.close();
}

describe('a reply is checked on every way it can come (invariant 1)', () => {
  it('as the server stops: a good one is stored, a refused one is not', async () => {
    for (const [text, stored] of [
      [REPLY, { ending: null, text: REPLY }],
      // It would be written once more (P2-8d), which the stop ends: the person is told to ask again.
      [FIGURE, { ending: 'server_stopped', text: SENTENCES.server_stopped }],
    ] as const) {
      // A service that has stopped takes no more messages, so each has its own.
      const runs = t.process();
      const where = await t.open();
      t.steps.push((request) => {
        void runs.stop();
        return says(text)(request);
      });
      expect(runs.post(A, where, 'hi').ok).toBe(true);
      await runs.settled(A);
      expect(ended(where)).toEqual(stored);
    }
  });

  it.each([
    ['stop', REPLY],
    ['stop', FIGURE],
    ['cancel', REPLY],
    ['cancel', FIGURE],
  ] as const)('a %s at each step after the model said "%s"', async (how, text) => {
    const checked =
      text === REPLY
        ? { ending: null, text: REPLY }
        : { ending: 'figures', text: SENTENCES.figures };
    const over = how === 'stop' ? 'server_stopped' : 'cancelled';
    const seen = new Set<string | null>();
    for (let n = 0; n <= 60; n++) {
      const runs = t.process();
      const where = await t.open();
      let answers = 0;
      let left = n;
      const tick = () => {
        if (left > 0) {
          left -= 1;
          queueMicrotask(tick);
        } else if (how === 'stop') void runs.stop();
        else runs.cancel(A, where, answers);
      };
      t.steps.push((request) => {
        queueMicrotask(tick);
        return says(text)(request);
      });
      const posted = runs.post(A, where, 'hi');
      if (!posted.ok) throw new Error(posted.code);
      answers = posted.message.id;
      await runs.settled(A);
      const last = ended(where);
      seen.add(last.ending);
      expect([checked, { ending: over, text: SENTENCES[over] }], `after ${n}`).toContainEqual(last);
      // The check was made on every reply that came, also on one a cancel then left out.
      if (text === FIGURE && row()?.status === 'completed') {
        expect(row()?.detail, `after ${n}`).toEqual({ reply_left_out: 'number_word' });
      }
    }
    // The race was met on both sides wherever it has two.
    expect(seen).toContain(checked.ending);
    if (how === 'cancel') expect(seen).toContain('cancelled');
  });

  it('a stop while the message waits for the database changes nothing in it', async () => {
    for (const [text, ending] of [
      [REPLY, null],
      [FIGURE, 'figures'],
    ] as const) {
      const runs = t.process();
      const where = await t.open();
      const free = lockAtStore();
      t.steps.push(says(text));
      runs.post(A, where, 'hi');
      await t.world.advance(2 * SEC);
      expect(t.texts(where)).toEqual(['hi']);
      const stopping = runs.stop();
      free();
      await t.world.advance(3 * SEC);
      await stopping;
      expect(ended(where)).toMatchObject({ ending });
    }
  });

  it('after a tool, after a retry, and in the final call of a forced finish', async () => {
    const seven = Array.from({ length: 7 }, (_, i) => look(i + 1));
    for (const before of [[], [look(1)], [fails('network')], seven] as Step[][]) {
      await t.ask(id, 'hi', ...before, says(FIGURE));
      expect(ended(), `${before.length} before`).toEqual({
        ending: 'figures',
        text: SENTENCES.figures,
      });
    }
    expect(t.requests.at(-1)?.tools).toEqual([]);
  });
});

describe('a reply with nothing to see in it is no answer', () => {
  it.each([
    ['NUL alone', '\0'],
    ['a zero-width space', '\u200B\u200B'],
    ['a Hangul filler', '\u3164'],
    ['a soft hyphen', '\u00AD'],
    ['a blank Braille cell', '\u2800'],
    ['a line break and a joiner', '\n\u200D'],
    ['white space', ' \n\t\u00A0\u3000'],
    ['all of them', '\0 \u200B\u3164\u00AD\u2800\n'],
  ])('%s', async (_, text) => {
    await t.ask(id, 'hi', says(text));
    expect(ended()).toEqual({ ending: 'no_answer', text: SENTENCES.no_answer });
  });

  it('its run says so, as that of any reply left out does', async () => {
    await t.ask(id, 'hi', says('\u200B'));
    expect(row()).toMatchObject({
      status: 'completed',
      detail: { reply_left_out: 'nothing_visible' },
    });
    expect(t.logs).toMatchObject([{ event: 'reply_left_out', rule: 'nothing_visible' }]);
  });

  it.each([
    ['a visible letter among them', '\u200Bа\u200B'],
    ['one full stop', '.'],
    ['Devanagari', 'क्षेत्र में दुकान'],
    ['Devanagari with a joiner', 'क्\u200Dष'],
    ['Persian with a non-joiner', 'می\u200Cخواهم'],
    ['Arabic with its vowel marks', 'مُحَمَّد'],
    ['an emoji sequence', '👩\u200D💻'],
    ['an emoji and its variant', '❤\uFE0F'],
  ])('kept as it was written: %s', async (_, text) => {
    await t.ask(id, 'hi', says(text));
    expect(ended()).toEqual({ ending: null, text });
  });

  it('a reference shows something, so a reply that is one is kept', async () => {
    const listing = await t.found();
    const text = `\u200B\u3164{price:${listing}}\u00AD`;
    const view = await t.ask(id, 'price?', look(listing), says(text));
    expect(ended()).toEqual({ ending: null, text });
    expect(lastReply(view).segments).toContainEqual(expect.objectContaining({ kind: 'price' }));
  });

  it('nothing beside anything that shows is ever nothing, for all of Unicode', () => {
    let nothing = 0;
    for (let point = 0; point <= 0x10ffff; point++) {
      const c = String.fromCodePoint(point);
      if (!showsNothing(c)) continue;
      nothing += 1;
      if (showsNothing(`${c}a`) || showsNothing(`{price:1}${c}`)) {
        expect.fail(`U+${point.toString(16)}`);
      }
      if (!/^[\s\p{Cc}\p{Cf}\p{M}\p{Default_Ignorable_Code_Point}\u2800]$/u.test(c)) {
        expect.fail(`U+${point.toString(16)} is something`);
      }
    }
    expect(nothing).toBeGreaterThan(6_000);
  }, 30_000);
});

describe('before the model has replied once, no forced finish asks it without its tools', () => {
  const CLAIM = 'The Widget Pro is in stock.';
  const tools = () => t.requests.map((r) => r.tools.length);

  it.each([76, 80, 85, 89])('the clock jumps %i s while the first call fails', async (seconds) => {
    await t.ask(
      id,
      'find me a widget pro',
      (request) => {
        t.world.clock.ms += seconds * SEC;
        return fails('network')(request);
      },
      says(CLAIM),
    );
    expect(tools()).toEqual([7]);
    expect(ended()).toEqual({ ending: 'deadline', text: SENTENCES.deadline });
    expect(row()).toMatchObject({
      status: 'completed',
      budgetHits: ['deadline'],
      detail: { stopped: 'no_reply_in_budget' },
    });
  });

  it('nor when the attempts that failed had read all the tokens a run may', async () => {
    const usage = {
      'gen_ai.usage.input_tokens': 130_000,
      'gen_ai.usage.cache_read.input_tokens': 0,
      'gen_ai.usage.cache_write.input_tokens': 0,
      'gen_ai.usage.output_tokens': 0,
      'gen_ai.usage.reasoning.output_tokens': 0,
    };
    const failed: Step = async (request) => {
      const result = await fails('server_error')(request);
      return result.ok ? result : { ok: false, failure: { ...result.failure, usage } };
    };
    await t.ask(id, 'find me a widget pro', failed, says(CLAIM));
    expect(tools()).toEqual([7]);
    expect(ended()).toEqual({ ending: 'budget', text: SENTENCES.budget });
    expect(row()).toMatchObject({
      status: 'completed',
      budgetHits: ['input_tokens'],
      detail: { stopped: 'no_reply_in_budget' },
    });
  });

  it('once it has replied, the final call is made as it was', async () => {
    await t.ask(
      id,
      'look',
      (request) => {
        t.world.clock.ms += 80 * SEC;
        return look(1)(request);
      },
      says(REPLY),
    );
    expect(tools()).toEqual([7, 0]);
    expect(ended()).toEqual({ ending: null, text: REPLY });
    expect(row()?.detail).toBeNull();
  });

  it('a cancel in that very moment is still the person’s', async () => {
    await t.ask(id, 'hi', (request) => {
      t.world.clock.ms += 80 * SEC;
      expect(stop()).toBe(true);
      return fails('network')(request);
    });
    expect(ended()).toEqual({ ending: 'cancelled', text: SENTENCES.cancelled });
  });
});

describe('a finished reply that was never stored leaves its reason on the run', () => {
  const busy = () => {
    throw new RunStoreBusyError();
  };

  it('its conversation was deleted while it waited for the database', async () => {
    vi.spyOn(t.store, 'appendAssistant').mockImplementationOnce(busy);
    t.steps.push(says(REPLY));
    await t.post(id, 'hi');
    await t.world.advance(0);
    expect(t.store.deleteConversation(A, id)).toBe('deleted');
    await t.settle();
    expect(row()).toMatchObject({ status: 'completed', detail: { reply_left_out: 'deleted' } });
    expect(t.logs.map((l) => l.event)).toEqual(['reply_not_kept']);
  });

  it('it could not be stored in any try, stopped or not', async () => {
    for (const stopped of [false, true]) {
      const never = vi.spyOn(t.store, 'appendAssistant').mockImplementation(busy);
      t.steps.push(says(REPLY));
      await t.post(id, 'hi');
      await t.world.advance(2 * SEC);
      if (stopped) expect(stop()).toBe(true);
      await t.settle();
      never.mockRestore();
      expect(t.texts(id).at(-1)).toBe('hi');
      expect(row()).toMatchObject({ detail: { reply_left_out: 'not_stored' } });
    }
  });

  it('an error in storing it left the plain sentence in its place, or nothing', async () => {
    const broken = () => {
      throw new Error('broken');
    };
    vi.spyOn(t.store, 'appendAssistant').mockImplementationOnce(broken);
    await t.ask(id, 'hi', says(REPLY));
    expect(ended()).toMatchObject({ ending: 'crashed' });
    expect(row()).toMatchObject({ detail: { reply_left_out: 'not_stored' } });
    vi.spyOn(t.store, 'appendAssistant').mockImplementation(broken);
    await t.ask(id, 'hi', says(REPLY));
    expect(t.texts(id).at(-1)).toBe('hi');
    expect(row()).toMatchObject({ detail: { reply_left_out: 'not_stored' } });
  });

  it('while the database is locked the run cannot say it either: the log does', async () => {
    vi.spyOn(t.store, 'appendAssistant').mockImplementation(busy);
    t.steps.push(says(REPLY));
    await t.post(id, 'hi');
    await t.world.advance(SEC);
    const other = openDatabase(t.world.tmp.file);
    other.exec('BEGIN IMMEDIATE');
    await t.settle();
    other.close();
    expect(row()?.detail).toBeNull();
    expect(t.logs.map((l) => l.event)).toEqual(['reply_not_stored', 'run_not_noted']);
  });

  it('one with no finished reply says nothing of one', async () => {
    vi.spyOn(t.store, 'appendAssistant').mockImplementation(busy);
    await t.ask(id, 'hi', fails('auth'));
    expect(row()?.detail).toBeNull();
  });
});

describe('a run that code ended cannot be replayed, and says why', () => {
  const replayed = () => {
    const stored = t.runStore.getRun(row()?.id ?? 0);
    if (stored === null) throw new Error('no run');
    return () => createReplay(stored, { secrets: [] });
  };

  it('the three ways code ends one', async () => {
    const jump: Step = (request) => {
      t.world.clock.ms += 80 * SEC;
      return fails('network')(request);
    };
    for (const [usd, step, why] of [
      [5, says(REPLY), 'too_dear_to_ask'],
      [1, fails('network'), 'first_call_failed'],
      [0.1, jump, 'no_reply_in_budget'],
    ] as const) {
      const inputNanosPerMTok = usd * 1_000_000_000;
      const standard = { ...PRICES.standard, inputNanosPerMTok };
      t.prices = {
        ...PRICES,
        standard: { ...standard, outputNanosPerMTok: 5 * inputNanosPerMTok },
      };
      t.steps.length = 0;
      await t.ask(id, 'hi', step);
      expect(t.runStore.getRun(row()?.id ?? 0)?.endReason).toBe(why);
      expect(t.runStore.listRuns().runs[0]?.endReason).toBe(why);
      expect(replayed()).toThrow(ReplayUnavailableError);
      expect(replayed()).toThrow(why);
    }
  });

  it('one the harness ended still can, a reply left out or not', async () => {
    for (const text of [REPLY, FIGURE]) {
      await t.ask(id, 'hi', says(text));
      expect(t.runStore.getRun(row()?.id ?? 0)?.endReason).toBeNull();
      expect(replayed()).not.toThrow();
    }
  });
});
