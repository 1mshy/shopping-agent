// A machine's clock that is set back or forward during a run (P2-S13a). Vitest's fake timers hold
// both clocks: `vi.setSystemTime` moves the time of day alone, while the timers and
// `performance.now()` keep the true time, as a real machine does. The lines (L1 to L14) are those
// of the ruling, named where a test holds one.
import { wireFailure } from '@agentic-dasher/llm';
import { FakeAdapter, fakeReply } from '@agentic-dasher/llm/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import {
  type Clock,
  defineTool,
  type RunEvent,
  recordRun,
  runAgent,
  startRun,
  systemClock,
} from '../src/index.ts';
import { MemoryRunStore } from '../src/testing.ts';
import {
  agentOptions,
  budget,
  callEcho,
  callSpec,
  drive,
  endpointFor,
  eventsOf,
  T0,
  useFakeClock,
} from './helpers.ts';

beforeEach(useFakeClock);
afterEach(() => {
  vi.useRealTimers();
});

const SEC = 1000;
const HOUR = 3600 * SEC;
/** The set-backs L1 names: from 20 ms to an hour. */
const BACKS = [20, 2 * SEC, 60 * SEC, HOUR];

/** The time of day moves by `ms`; no timer fires for it and the true time stays. */
const move = (ms: number) => vi.setSystemTime(Date.now() + ms);

/** Every instant a run's events hold, each after the one it must not precede. */
function outOfOrder(events: readonly RunEvent[]): string[] {
  const bad: string[] = [];
  const start = eventsOf(events, 'run_started')[0]?.at ?? Number.NaN;
  let last = start;
  for (const e of events) {
    const at = 'at' in e ? e.at : e.endedAt;
    if (!(at >= last)) bad.push(`${e.type} at ${at - start} after ${last - start}`);
    last = Math.max(last, at);
    if ('startedAt' in e && !(e.endedAt >= e.startedAt && e.startedAt >= start)) {
      bad.push(`${e.type} from ${e.startedAt - start} to ${e.endedAt - start}`);
    }
    if (e.type === 'model_call') {
      for (const a of e.attempts) if (!(a.endedAt >= a.startedAt)) bad.push('attempt');
    }
  }
  return bad;
}

const MOMENTS = [
  'before the first call',
  'in the model call',
  'in the wait before a retry',
  'in a tool',
  'in the last call',
] as const;

/** A chat run of two turns, one retry and one tool; `at` is called at each of its moments. */
function script(at: (moment: (typeof MOMENTS)[number]) => void) {
  const fake = new FakeAdapter([
    { failure: wireFailure('server_error', { message: 'try again' }) },
    { reply: callEcho('c1', 'a') },
    { reply: fakeReply('Done.') },
  ]);
  // Each answer takes 500 ms of true time, as a network does (the fake's own delay is by the day).
  const answer = fake.call.bind(fake);
  fake.call = async (endpoint, request) => {
    await new Promise((resolve) => setTimeout(resolve, 500));
    return answer(endpoint, request);
  };
  const store = new MemoryRunStore();
  const errors: string[] = [];
  const recorder = recordRun({
    store,
    profileId: 1,
    secrets: [],
    onStoreError: (f) => errors.push(`${f.operation}: ${String(f.error)}`),
  });
  const tool = defineTool({
    definition: {
      name: 'echo',
      description: 'Echoes its text.',
      inputSchema: {
        type: 'object',
        properties: { text: { type: 'string' } },
        required: ['text'],
      },
      strict: true,
    },
    schema: z.strictObject({ text: z.string() }),
    execute: async ({ text }) => {
      setTimeout(() => at('in a tool'), 100);
      await new Promise((resolve) => setTimeout(resolve, 200));
      return text;
    },
  });
  const started = performance.now();
  const after = (ms: number, moment: (typeof MOMENTS)[number]) =>
    setTimeout(() => at(moment), ms - (performance.now() - started));
  // The run: 0 to 500 the failure, to 1,500 the wait, to 2,000 the call, to 2,200 the tool, to 2,700.
  after(250, 'in the model call');
  after(1000, 'in the wait before a retry');
  after(2450, 'in the last call');
  const work = runAgent(
    agentOptions(endpointFor(fake), {
      tools: [tool],
      onEvent: (event) => {
        recorder.onEvent(event);
        if (event.type === 'run_started') at('before the first call');
      },
    }),
  );
  return { work, fake, store, recorder, errors };
}

describe('a clock set back during a run', () => {
  it.each(BACKS.flatMap((back) => MOMENTS.map((moment) => [back, moment] as const)))(
    'L1, L2: by %i ms %s: every end is at or after its start and the record is whole',
    async (back, moment) => {
      let moved = 0;
      const { work, store, recorder, errors } = script((m) => {
        if (m !== moment) return;
        moved += 1;
        move(-back);
      });
      const result = await drive(work);
      expect(moved).toBe(1);
      expect(result.status).toBe('completed');
      expect(outOfOrder(result.events)).toEqual([]);
      // The recorder took every step and the end, and the row says what the run did.
      expect(errors).toEqual([]);
      const stored = store.getRun(recorder.runId as number);
      expect(stored?.steps).toHaveLength(3);
      const row = stored?.record;
      expect(row).toMatchObject({ status: 'completed', turns: 2, cost: result.cost });
      expect(Date.parse(row?.endedAt as string) - Date.parse(row?.startedAt as string)).toBe(2700);
    },
  );

  it('L14: moved more than once, it stays whole', async () => {
    for (const [first, second, third] of [
      [-HOUR, HOUR, -HOUR],
      [-2 * SEC, 1 * SEC, -60 * SEC],
      [10 * SEC, -10 * SEC, 0],
    ] as const) {
      const { work, errors } = script((m) => {
        if (m === 'in the model call') move(first);
        if (m === 'in a tool') move(second);
        if (m === 'in the last call') move(third);
      });
      const result = await drive(work);
      expect(result.status).toBe('completed');
      expect(outOfOrder(result.events)).toEqual([]);
      expect(errors).toEqual([]);
    }
  });
});

/** A call that ignores the deadline and the signal: only the harness's own guard ends it. */
function deaf() {
  const fake = new FakeAdapter();
  fake.call = () => new Promise(() => {});
  return fake;
}

describe('the deadline of a run whose clock moves', () => {
  it.each(BACKS.flatMap((back) => [0, 1, 10 * SEC, 59 * SEC].map((at) => [back, at] as const)))(
    'L3: set back by %i ms, %i ms in: a call that never returns is given up on true time',
    async (back, at) => {
      const from = performance.now();
      const work = runAgent(agentOptions(endpointFor(deaf())));
      if (at === 0) move(-back);
      else setTimeout(() => move(-back), at);
      const result = await drive(work);
      // The deadline of 60 s and the second of grace, not one second and an hour.
      expect(performance.now() - from).toBe(61 * SEC);
      expect(result.budgetHits).toEqual(['deadline']);
      expect(outOfOrder(result.events)).toEqual([]);
    },
  );

  it.each(BACKS)('L3: set back by %i ms before a retry, the wait is no longer', async (back) => {
    const fake = new FakeAdapter([
      { failure: wireFailure('server_error', { message: 'try again' }) },
      { reply: fakeReply('Done.') },
    ]);
    const from = performance.now();
    const work = runAgent(agentOptions(endpointFor(fake)));
    setTimeout(() => move(-back), 300);
    expect((await drive(work)).status).toBe('completed');
    expect(performance.now() - from).toBe(1 * SEC);
  });

  it('L3: a jump forward past the deadline cuts the run, as it always did', async () => {
    const fake = new FakeAdapter([{ reply: callEcho('c1', 'a'), delayMs: 10 * SEC }]);
    const from = performance.now();
    const work = runAgent(agentOptions(endpointFor(fake)));
    setTimeout(() => move(HOUR), 5 * SEC);
    const result = await drive(work);
    expect(result.budgetHits).toEqual(['deadline']);
    expect(performance.now() - from).toBeLessThanOrEqual(11 * SEC);
  });

  it.each([
    ['back, then forward again', -HOUR, HOUR],
    ['back, then half way forward', -HOUR, HOUR / 2],
    ['forward by less than what is left, then back', 20 * SEC, -20 * SEC],
    ['forward alone, as today', 20 * SEC, 0],
  ])('L14: %s: the deadline is neither missed nor early beyond the jump', async (_, a, b) => {
    const from = performance.now();
    const work = runAgent(agentOptions(endpointFor(deaf())));
    setTimeout(() => move(a), 10 * SEC);
    setTimeout(() => move(b), 20 * SEC);
    await drive(work);
    // The first call works to 48 s (the rest is kept for the final one) and is given up at 49. After
    // a jump forward nothing is left by then, as today; one that was taken back before anything read
    // the clock left no trace.
    expect(performance.now() - from).toBe((a + b > 0 ? 49 : 61) * SEC);
  });
});

describe('the deadline an adapter is handed (L5)', () => {
  it('is the run deadline less the lead of the run clock, and the record keeps the run deadline', async () => {
    const fake = new FakeAdapter([{ reply: fakeReply('One.') }, { reply: fakeReply('Two.') }]);
    const run = startRun({ type: 'chat', budget: budget() });
    await drive(run.call(callSpec(endpointFor(fake))));
    move(-HOUR);
    await drive(run.call(callSpec(endpointFor(fake))));
    run.end('completed');
    expect(fake.calls[0]?.request.deadlineAt).toBe(T0 + 60 * SEC);
    // One millisecond late, so that an adapter's own timeout is never before the run's deadline.
    expect(fake.calls[1]?.request.deadlineAt).toBe(T0 - HOUR + 60 * SEC + 1);
    const asked = eventsOf(run.events, 'model_call').map(
      (e) => (e.request as { deadlineAt: number }).deadlineAt,
    );
    expect(asked).toEqual([T0 + 60 * SEC, T0 + 60 * SEC]);
  });

  it.each([
    ['just before the call', 30, 30],
    ['some seconds before the call', 10, 30],
  ])('leaves a call what is left of the run, set back %s', async (_, movedAt, calledAt) => {
    const fake = new FakeAdapter([{ reply: fakeReply('One.') }]);
    const run = startRun({ type: 'chat', budget: budget() });
    vi.advanceTimersByTime(movedAt * SEC);
    move(-HOUR);
    vi.advanceTimersByTime((calledAt - movedAt) * SEC);
    const asked = Date.now();
    await drive(run.call(callSpec(endpointFor(fake))));
    run.end('completed');
    // 30 s of the 60 are gone: not the whole 60 again, which is what the run's start would give.
    expect((fake.calls[0]?.request.deadlineAt ?? 0) - asked).toBe(30 * SEC + 1);
  });

  it('ends an honest adapter at the run deadline when the clock went back before the call', async () => {
    const fake = new FakeAdapter([{ reply: fakeReply('Too late.'), delayMs: 2 * HOUR }]);
    const from = performance.now();
    const run = startRun({ type: 'chat', budget: budget() });
    move(-HOUR);
    const result = await drive(run.call(callSpec(endpointFor(fake))));
    expect(result).toEqual({ kind: 'budget', budget: 'deadline' });
    expect(performance.now() - from).toBe(60 * SEC + 1);
    run.end('completed');
  });

  it('is cut by the guard, on true time, when the clock goes back during the call', async () => {
    const fake = new FakeAdapter([{ reply: fakeReply('Too late.'), delayMs: 2 * HOUR }]);
    const from = performance.now();
    const run = startRun({ type: 'chat', budget: budget() });
    setTimeout(() => move(-HOUR), 5 * SEC);
    const result = await drive(run.call(callSpec(endpointFor(fake))));
    expect(result).toEqual({ kind: 'budget', budget: 'deadline' });
    expect(performance.now() - from).toBe(61 * SEC);
    run.end('completed');
  });
});

describe('what a run leaves behind and what it changes', () => {
  it('L4: the next run starts at the time of day', () => {
    const first = startRun({ type: 'chat', budget: budget() });
    move(-HOUR);
    first.end('completed');
    expect(eventsOf(first.events, 'run_ended')[0]?.at).toBe(T0);
    const second = startRun({ type: 'chat', budget: budget() });
    expect(second.startedAt).toBe(T0 - HOUR);
    second.end('completed');
  });

  it('L7: without a clock change every event is stamped with the time of day', async () => {
    const seen: number[] = [];
    const fake = new FakeAdapter([
      { reply: callEcho('c1', 'a'), delayMs: 700 },
      { reply: fakeReply('Done.'), delayMs: 1300 },
    ]);
    const work = runAgent(
      agentOptions(endpointFor(fake), {
        onEvent: (e) => seen.push(('at' in e ? e.at : e.endedAt) - Date.now()),
      }),
    );
    expect((await drive(work)).status).toBe('completed');
    expect(seen.length).toBeGreaterThan(4);
    expect(new Set(seen)).toEqual(new Set([0]));
  });

  it('L7: on the real clocks too, within 100 ms', async () => {
    vi.useRealTimers();
    const run = startRun({ type: 'chat', budget: budget() });
    expect(Math.abs(run.startedAt - Date.now())).toBeLessThan(100);
    for (let i = 0; i < 20; i++) {
      await run.clock.sleep(10, run.signal);
      expect(Math.abs(run.clock.now() - Date.now())).toBeLessThan(100);
    }
    run.end('completed');
  });

  it('L8: a clock that names no monotone source holds the last value', async () => {
    const { monotonic: _, ...unnamed } = systemClock;
    const run = startRun({ type: 'chat', budget: budget(), clock: unnamed });
    move(-HOUR);
    vi.advanceTimersByTime(30 * SEC);
    expect(run.clock.now()).toBe(T0);
    vi.advanceTimersByTime(HOUR);
    expect(run.clock.now()).toBe(T0 + 30 * SEC);
    run.end('completed');
  });
});

describe('L13: a machine that slept', () => {
  /** The time of day goes on by `ms` with every timer stopped, as a host that sleeps and wakes. */
  const sleeps = [
    ['stands still during sleep', (_: number) => {}],
    ['goes on during sleep', (ms: number) => ms],
  ] as const;

  it.each(sleeps)('with a monotone source that %s, a run is over on waking', async (_, slept) => {
    let offset = 0;
    const clock: Clock = { ...systemClock, monotonic: () => performance.now() + offset };
    const fake = new FakeAdapter([{ reply: callEcho('c1', 'a'), delayMs: 20 * SEC }]);
    const from = performance.now();
    const work = runAgent(agentOptions(endpointFor(fake), { clock }));
    setTimeout(() => {
      move(10 * 60 * SEC);
      offset += slept(10 * 60 * SEC) ?? 0;
    }, 10 * SEC);
    const result = await drive(work);
    // Awake for 20 s (the call had 10 left), by the time of day ten minutes past its deadline.
    expect(performance.now() - from).toBeLessThanOrEqual(21 * SEC);
    expect(result.budgetHits).toEqual(['deadline']);
    expect(outOfOrder(result.events)).toEqual([]);
  });

  it.each(sleeps)(
    'with a monotone source that %s, a call is waited for no longer than today',
    async (_, slept) => {
      let offset = 0;
      const clock: Clock = { ...systemClock, monotonic: () => performance.now() + offset };
      const from = performance.now();
      const run = startRun({ type: 'chat', budget: budget(), clock });
      setTimeout(() => {
        move(10 * 60 * SEC);
        offset += slept(10 * 60 * SEC) ?? 0;
      }, 10 * SEC);
      await drive(run.call(callSpec(endpointFor(deaf()))));
      run.end('completed');
      // The guard's timer has what it had left when the machine slept, as before this clock.
      expect(performance.now() - from).toBe(61 * SEC);
    },
  );
});
