// P2-8b2a-f1b: what a chat run does when its USD 0.05 is short before the model has replied once. The
// named cases M1, M2 and L1 of the review of PR 100, through the routes with a scripted model.
import type { EndpointPrices } from '@agentic-dasher/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { SENTENCES } from '../../src/chat/sentences.ts';
import { TRANSCRIPT_MAX_BYTES } from '../../src/chat/transcript.ts';
import { A } from './harness.ts';
import { asks, fails, PRICES, says, Talk, wordsOf } from './run-harness.ts';

const NO_REFS = { searchRunIds: [], proposalIds: [] };
const CLAIM = 'The Widget Pro is in stock at most shops.';

let t: Talk;
let id: number;
beforeEach(async () => {
  t = new Talk();
  id = await t.open();
});
afterEach(() => t.dispose());

/** `usd` a million tokens in, five times that out, the cache prices as Anthropic's lists have them. */
function priced(usd: number): void {
  const nanos = (x: number) => Math.round(x * usd * 1_000_000_000);
  const standard: EndpointPrices['standard'] = {
    inputNanosPerMTok: nanos(1),
    outputNanosPerMTok: nanos(5),
    cacheReadNanosPerMTok: nanos(0.1),
    cacheWriteNanosPerMTok: nanos(1.25),
  };
  t.prices = { ...PRICES, standard };
}
/** The tools each call since the `from`th was offered. */
const tools = (from = 0) => t.requests.slice(from).map((r) => r.tools.length);
/** The words of each message of a request; the first without the prompt's own part. */
const said = (request: number) =>
  (t.requests[request]?.messages ?? []).map((m) =>
    typeof m.content === 'string'
      ? m.content
      : m.content.map((p) => ('text' in p ? p.text : '')).at(-1),
  );
/** An answered exchange of the past, stored as a run would have. */
function exchange(question: string, answer: string): void {
  t.store.appendUser(A, id, question);
  t.store.appendAssistant(A, id, { text: answer, runId: null, refs: NO_REFS });
}

describe('M1: the first call fails and its retry does not fit the money', () => {
  it.each(['network', 'server_error', 'rate_limited'] as const)(
    '%s: no call without tools, and the model failed',
    async (kind) => {
      priced(1);
      const view = await t.ask(id, 'find me a widget pro', fails(kind), says(CLAIM));
      expect(tools()).toEqual([7]);
      expect(wordsOf(view)).toBe(SENTENCES.model_failed);
      // The attempt that was sent stands at what it held; the row says that code ended the run.
      const [row] = t.runRows();
      expect(row).toMatchObject({ status: 'failed', turns: 1, budgetHits: ['spend'] });
      expect(row?.costNanos).toBeGreaterThan(0);
      expect(row?.detail).toEqual({ stopped: 'first_call_failed' });
      expect(t.store.messages(A, id)?.at(-1)).toMatchObject({ runId: row?.id });
    },
  );

  it('at USD 0.10 the same failure is tried again, with the tools, and answered', async () => {
    for (const kind of ['network', 'server_error', 'rate_limited'] as const) {
      const from = t.requests.length;
      expect(wordsOf(await t.ask(id, 'find me a widget pro', fails(kind), says('Hi.')))).toBe(
        'Hi.',
      );
      expect(tools(from)).toEqual([7, 7]);
      expect(t.runRows().at(-1)).toMatchObject({ status: 'completed', budgetHits: [] });
      expect(t.runRows().at(-1)?.detail).toBeNull();
    }
  });

  it('once the model has replied, the forced finish is as it was', async () => {
    priced(1);
    const look = asks([['list_watches', {}]]);
    const view = await t.ask(id, 'my watches?', look, fails('server_error'), says('None.'));
    expect(tools()).toEqual([7, 7, 0]);
    expect(wordsOf(view)).toBe('None.');
    expect(t.runRows()).toMatchObject([
      { status: 'completed', budgetHits: ['spend'], detail: null },
    ]);
  });

  it('a budget other than money before the first reply: no call without tools either', async () => {
    // The clock passes the run's working deadline while the first call fails.
    const view = await t.ask(
      id,
      'hi',
      (request) => {
        t.world.clock.ms += 80_000;
        return fails('network')(request);
      },
      says(''),
    );
    expect(tools()).toEqual([7]);
    expect(wordsOf(view)).toBe(SENTENCES.deadline);
    expect(t.runRows()).toMatchObject([{ status: 'completed', budgetHits: ['deadline'] }]);
  });
});

describe('M2: older messages are left out until the first call fits the money', () => {
  it.each([
    [60, 1_000],
    [200, 1_500],
  ])('USD 1: 15 questions of %i characters, answers of %i: each is asked', async (q, a) => {
    priced(1);
    const kept: number[] = [];
    for (let i = 0; i < 15; i++) {
      const question = `${i} `.padEnd(q, 'q');
      const from = t.requests.length;
      await t.ask(id, question, says('word '.repeat(a / 5)));
      expect(tools(from), `question ${i + 1}`).toEqual([7]);
      const sent = t.requests.at(-1)?.messages ?? [];
      expect(sent[0]?.role).toBe('user');
      // The newest whole messages, in order, down to the question.
      expect(said(from)).toEqual(t.texts(id).slice(0, -1).slice(-sent.length));
      expect(said(from).at(-1)).toBe(question);
      kept.push(sent.length);
    }
    // No more is left out than has to be: the review measured, with nothing left out, the longest
    // conversation that was asked (4 answers before the question at 60 / 1,000; 2 at 200 / 1,500).
    const most = a === 1_000 ? 9 : 5;
    const whole = Array.from({ length: 15 }, (_, i) => 2 * i + 1);
    expect(kept).toEqual(whole.map((n) => Math.min(n, most)));
    expect(t.texts(id)).not.toContain(SENTENCES.too_dear);
  });

  it('a question that does not fit alone is refused, whatever came before it', async () => {
    priced(1);
    exchange('hi', 'Hello.');
    expect(wordsOf(await t.ask(id, 'a'.repeat(8_000), says('no')))).toBe(SENTENCES.too_dear);
    expect(t.requests).toEqual([]);
    // It fits at the usual price, and a short one at this price does.
    t.steps.length = 0;
    expect(wordsOf(await t.ask(id, 'a widget', says('Hi.')))).toBe('Hi.');
    priced(0.1);
    expect(wordsOf(await t.ask(id, 'a'.repeat(8_000), says('Hi.')))).toBe('Hi.');
  });

  it.each([0.1, 0.5])('at USD %f nothing is left out for money, up to the 12 KiB', async (usd) => {
    priced(usd);
    exchange('oldest', 'left out: the messages after it fill the transcript');
    for (let i = 0; i < 5; i++) exchange('q'.repeat(1_000), 'a'.repeat(1_000));
    const last = 'c'.repeat(TRANSCRIPT_MAX_BYTES - 10_000);
    await t.ask(id, last, says('Hi.'));
    expect(said(0)).toEqual(t.texts(id).slice(2, -1));
    expect(said(0)).toHaveLength(11);
    // Neither where the endpoint has no price to go by.
    t.prices = null;
    await t.ask(id, 'x', says('Hi.'));
    expect(said(1)).toHaveLength(11);
  });

  it('asks the breaker only for the call itself, so none of its trials is used up', async () => {
    priced(1);
    for (let i = 0; i < 8; i++) exchange('q'.repeat(60), 'a'.repeat(1_000));
    let asked = 0;
    Object.defineProperty(t.breaker, 'open', {
      get: () => {
        asked += 1;
        return false;
      },
    });
    await t.ask(id, 'and?', says('Hi.'));
    expect(said(0).length).toBeLessThan(17);
    expect(asked).toBe(1);
    expect(t.breaker.told).toEqual(['success']);
    // One run, whatever was tried to find what fits.
    expect(t.runRows()).toHaveLength(1);
  });

  it('a cancel while it is found out what fits ends as a cancel', async () => {
    priced(1);
    for (let i = 0; i < 8; i++) exchange('q'.repeat(60), 'a'.repeat(1_000));
    const posted = t.runs.post(A, id, 'and?');
    if (!posted.ok) throw new Error(posted.code);
    // In the same tick, so while the first rehearsal goes on.
    expect(t.runs.cancel(A, id, posted.message.id)).toBe(true);
    await t.settle();
    expect(t.requests).toEqual([]);
    expect(t.runRows()).toMatchObject([{ status: 'cancelled', turns: 0, detail: null }]);
    expect(t.texts(id).at(-1)).toBe(SENTENCES.cancelled);
  });
});

describe('L1: the row of a run too dear to ask', () => {
  it('is completed, with the hit, and says that code stopped it before any call', async () => {
    priced(5);
    const view = await t.ask(id, 'a widget', says('no'));
    expect(wordsOf(view)).toBe(SENTENCES.too_dear);
    const [row] = t.runRows();
    expect(row).toMatchObject({
      status: 'completed',
      budgetHits: ['spend'],
      turns: 0,
      costNanos: 0,
      detail: { stopped: 'too_dear_to_ask' },
    });
    expect(t.store.messages(A, id)?.at(-1)).toMatchObject({ runId: row?.id });
    expect(t.logs).toEqual([]);
    // What reads runs by their status finds it among the completed.
    const by = (status: 'completed' | 'cancelled') => t.runStore.listRuns({ status }).runs.length;
    expect([by('completed'), by('cancelled')]).toEqual([1, 0]);
    expect(t.runStore.getRun(row?.id ?? 0)).toMatchObject({
      ...{ endReason: 'too_dear_to_ask', steps: [] },
    });
  });

  it('a person’s cancel still is a cancelled run', async () => {
    t.steps.push(t.hangs);
    await t.post(id, 'hi');
    await t.cancel(id);
    await t.settle();
    expect(t.runRows()).toMatchObject([{ status: 'cancelled', budgetHits: [], detail: null }]);
  });
});
