// `Run.affords` (P2-M1 fix round 3): the money gate's answer before a call is made. It must be the
// gate's own, whatever the prices and whatever the run has spent or holds, and asking must cost
// nothing.
import { FakeAdapter, fakeReply } from '@agentic-dasher/llm/testing';
import type { EndpointPriceCard, EndpointPrices } from '@agentic-dasher/shared';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { startRun } from '../src/index.ts';
import { budget, callSpec, drive, endpointFor, PRICES, usage, useFakeClock } from './helpers.ts';

beforeEach(useFakeClock);
afterEach(() => {
  vi.useRealTimers();
});

/** Room for one call of `callSpec` at PRICES and a little more: about 2,500 tokens. */
const CAP = { amountNanos: 4_000_000, currency: 'USD' } as const;
const text = (n: number) => [
  { role: 'user' as const, content: [{ type: 'text' as const, text: 'x'.repeat(n) }] },
];

it('counts what the run has settled and what a call in flight holds, not the cap alone', async () => {
  const fake = new FakeAdapter([
    { reply: fakeReply('a', { usage: usage(1500, 20) }), delayMs: 1000 },
  ]);
  const endpoint = endpointFor(fake);
  const run = startRun({ type: 'chat', budget: budget({ maxSpend: CAP }) });
  const [small, large] = [0, 1000].map((n) => callSpec(endpoint, { messages: text(n) })) as [
    ReturnType<typeof callSpec>,
    ReturnType<typeof callSpec>,
  ];
  expect([run.affords(small), run.affords(large)]).toEqual([true, true]);
  const call = run.call(small);
  await vi.advanceTimersByTimeAsync(10);
  // In flight: its worst case, about 2,500 of the 4,000, is held.
  expect(run.affords(small)).toBe(false);
  await drive(call);
  // Settled at 1,520: the small call fits again, the large one no longer.
  expect([run.affords(small), run.affords(large)]).toEqual([true, false]);
  run.end('completed');
});

it('with a price missing, a call may start while the cap is not reached and not after', async () => {
  const prices = { ...PRICES, standard: { ...PRICES.standard, outputNanosPerMTok: null } };
  for (const [spent, room] of [
    [3999, true],
    [4000, false],
  ] as const) {
    const run = startRun({ type: 'chat', budget: budget({ maxSpend: CAP }) });
    const first = new FakeAdapter([{ reply: fakeReply('a', { usage: usage(spent, 0) }) }]);
    await drive(run.call(callSpec(endpointFor(first))));
    const fake = new FakeAdapter([{ reply: fakeReply('b') }]);
    const spec = callSpec(endpointFor(fake, { prices }));
    expect(run.affords(spec)).toBe(room);
    expect((await drive(run.call(spec))).kind).toBe(room ? 'reply' : 'budget');
    run.end('completed');
  }
});

it('says what the gate then does, on random prices, sizes and spending, and leaves no trace', async () => {
  let state = 7;
  const random = () => {
    state = (Math.imul(state, 1_103_515_245) + 12_345) & 0x7fffffff;
    return state / 0x80000000;
  };
  const price = () => Math.floor(10 ** (8 + 2 * random()));
  /** Only the standard card can lack a price. */
  const standard = (): EndpointPriceCard => ({
    inputNanosPerMTok: random() < 0.1 ? null : price(),
    outputNanosPerMTok: random() < 0.1 ? null : price(),
    cacheReadNanosPerMTok: null,
    cacheWriteNanosPerMTok: random() < 0.5 ? null : price(),
  });
  const long = () => ({
    inputNanosPerMTok: price(),
    outputNanosPerMTok: price(),
    cacheReadNanosPerMTok: price(),
    cacheWriteNanosPerMTok: price(),
  });
  const prices = (): EndpointPrices | null =>
    random() < 0.1
      ? null
      : {
          currency: random() < 0.1 ? 'EUR' : 'USD',
          standard: standard(),
          longPrompt: random() < 0.5 ? null : { aboveInputTokens: 3000, card: long() },
        };
  const seen = { sent: 0, refused: 0 };
  for (let i = 0; i < 300; i++) {
    const run = startRun({ type: 'chat', budget: budget({ maxSpend: CAP }) });
    // Some of the cap, all of it, or more than all of it is spent first.
    const spent = Math.floor(random() * 5000);
    const first = new FakeAdapter([{ reply: fakeReply('a', { usage: usage(spent, 0) }) }]);
    await drive(run.call(callSpec(endpointFor(first, { prices: PRICES }))));
    const fake = new FakeAdapter([{ reply: fakeReply('b') }]);
    const spec = callSpec(endpointFor(fake, { prices: prices() }), {
      messages: text(Math.floor(random() * 3000)),
    });
    const before = [run.events.length, run.turns, run.budgetHits.length, run.totals('completed')];
    const said = run.affords(spec);
    expect([run.events.length, run.turns, run.budgetHits.length, run.totals('completed')]).toEqual(
      before,
    );
    const result = await drive(run.call(spec));
    expect(result.kind, `round ${i}`).toBe(said ? 'reply' : 'budget');
    if (result.kind === 'budget') expect(result.budget).toBe('spend');
    seen[said ? 'sent' : 'refused'] += 1;
    run.end('completed');
  }
  expect(Math.min(seen.sent, seen.refused)).toBeGreaterThan(30);
});
