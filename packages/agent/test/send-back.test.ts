// P2-8d: an answer the caller sends back is written once more, with no tool, inside the run's own
// budgets; whatever comes of that, it is never asked a second time.
import { textOf, toolCall, wireFailure } from '@agentic-dasher/llm';
import { FakeAdapter, type FakeStep, fakeReply } from '@agentic-dasher/llm/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { type AgentOptions, runAgent } from '../src/index.ts';
import {
  agentOptions,
  budget,
  callEcho,
  drive,
  endpointFor,
  eventsOf,
  usage,
  useFakeClock,
} from './helpers.ts';

beforeEach(useFakeClock);
afterEach(() => {
  vi.useRealTimers();
});

const AGAIN = 'Write it again.';
/** Every answer that says "bad" is sent back. */
const sendBack: NonNullable<AgentOptions<string>['sendBack']> = (reply) =>
  textOf(reply.content).includes('bad') ? AGAIN : null;

async function run(steps: readonly FakeStep[], patch: Partial<AgentOptions<string>> = {}) {
  const fake = new FakeAdapter([...steps]);
  const result = await drive(runAgent(agentOptions(endpointFor(fake), { sendBack, ...patch })));
  const { outcome } = result;
  const said = outcome.kind === 'answer' ? textOf(outcome.reply.content) : outcome.kind;
  return { fake, result, said };
}
const says = (text: string): FakeStep => ({ reply: fakeReply(text) });

describe('an answer that is sent back', () => {
  it('is asked for once more, with no tool, after the words of the caller', async () => {
    const { fake, result, said } = await run([
      { reply: callEcho('c1', 'a') },
      says('bad'),
      says('good'),
      says('never sent'),
    ]);
    expect(said).toBe('good');
    expect(fake.calls).toHaveLength(3);
    const [, first, again] = fake.calls.map((c) => c.request);
    expect(first?.tools).toHaveLength(1);
    expect(again?.tools).toEqual([]);
    expect(again?.messages.slice(-2)).toEqual([
      { role: 'assistant', content: [{ type: 'text', text: 'bad' }] },
      { role: 'user', content: [{ type: 'text', text: AGAIN }] },
    ]);
    // Both writings are model calls of the run, and neither is a forced finish's.
    expect(result).toMatchObject({ status: 'completed', turns: 3, budgetHits: [] });
    expect(eventsOf(result.events, 'model_call').map((e) => e.final)).toEqual([
      false,
      false,
      false,
    ]);
    expect(result.outcome).toMatchObject({ forced: false });
  });

  it('is not when the caller has nothing to say of it, and the caller hears the tool calls', async () => {
    const heard: string[][] = [];
    const { fake, said } = await run([{ reply: callEcho('c1', 'a') }, says('good')], {
      sendBack: (_, calls) => {
        heard.push(calls.map((c) => c.content));
        return null;
      },
    });
    expect([said, fake.calls.length, heard]).toEqual(['good', 2, [['echo:a']]]);
  });

  it('is never sent back twice: the second writing is the answer, whatever it says', async () => {
    const { fake, said } = await run([says('bad'), says('bad again'), says('never sent')]);
    expect([said, fake.calls.length]).toEqual(['bad again', 2]);
  });

  it.each([
    ['says nothing', { reply: fakeReply(' ') }],
    [
      'is cut',
      { reply: fakeReply('go', { stop: { kind: 'truncated', limit: 'max_output_tokens' } }) },
    ],
    [
      'is refused',
      { reply: fakeReply('', { stop: { kind: 'refusal', category: null, explanation: null } }) },
    ],
    ['calls a tool', { reply: fakeReply([toolCall('f1', 'echo', '{"text":"x"}')]) }],
    [
      'calls a tool beside its words and says that it ended',
      {
        reply: fakeReply([{ type: 'text', text: 'good' }, toolCall('f1', 'echo', '{"text":"x"}')], {
          stop: { kind: 'end_turn' },
        }),
      },
    ],
    ['fails', { failure: wireFailure('bad_request', { status: 400 }) }],
  ] as const)('stands as it was written when the second one %s', async (_, step) => {
    const { fake, result, said } = await run([says('bad'), step, says('never sent')]);
    expect([said, fake.calls.length, result.status]).toEqual(['bad', 2, 'completed']);
    expect(result.toolCalls).toEqual([]);
  });

  it.each([
    ['input_tokens', { maxInputTokens: 10_000 }, usage(10_000, 1)],
    ['spend', { maxSpend: { amountNanos: 20_000_000, currency: 'USD' } }, usage(100, 19_800)],
  ] as const)('is not asked for again once the run has no %s left', async (hit, patch, used) => {
    const { fake, result, said } = await run(
      [{ reply: fakeReply('bad', { usage: used }) }, says('never sent')],
      { budget: budget(patch) },
    );
    expect([said, fake.calls.length]).toEqual(['bad', 1]);
    expect(result).toMatchObject({ status: 'completed', budgetHits: [hit] });
  });

  it('takes the turn kept for a final call', async () => {
    const turns = await run([{ reply: callEcho('c1', 'a') }, says('bad'), says('good')], {
      budget: budget({ maxTurns: 3 }),
    });
    expect(turns.said).toBe('good');
  });

  it('takes the time kept for a final call, and no more', async () => {
    // Of 60 s the last 12 are kept: a normal call is cut at 48, and this one ends at 52.
    const slow = await run([
      { ...says('bad'), delayMs: 47_000 },
      { ...says('good'), delayMs: 5_000 },
    ]);
    expect([slow.said, slow.result.budgetHits]).toEqual(['good', []]);
    const late = await run([says('bad'), { ...says('good'), delayMs: 70_000 }]);
    expect([late.said, late.result.budgetHits]).toEqual(['bad', ['deadline']]);
  });

  it('ends cancelled when the run is cancelled while it is written again', async () => {
    const stop = new AbortController();
    const { said, result } = await run([says('bad'), { ...says('good'), delayMs: 5_000 }], {
      signal: stop.signal,
      sendBack: (reply, calls) => {
        setTimeout(() => stop.abort(), 1_000);
        return sendBack(reply, calls);
      },
    });
    expect([said, result.status]).toEqual(['finisher', 'cancelled']);
  });

  it('is not one of a forced finish, nor one that says nothing or was cut', async () => {
    const forced = await run([{ reply: callEcho('c1', 'a') }, says('bad'), says('never sent')], {
      budget: budget({ maxTurns: 2 }),
    });
    expect([forced.said, forced.fake.calls.length]).toEqual(['bad', 2]);
    const asked = vi.fn(() => AGAIN);
    const empty = await run([says(' ')], { sendBack: asked });
    expect(empty.result.outcome).toMatchObject({ reason: { kind: 'empty_reply' } });
    const cut = fakeReply('bad', { stop: { kind: 'truncated', limit: 'max_output_tokens' } });
    await run([{ reply: cut }], { sendBack: asked, onTruncated: () => 'answer' });
    expect(asked).not.toHaveBeenCalled();
  });
});
