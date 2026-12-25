// The clocks the runtime gives a search (P2-S13a): beside the machine's own, `performance.now()`;
// beside another that names no monotone source, none, so its last value is held.
import { schema } from '@agentic-dasher/db';
import { EndpointKey } from '@agentic-dasher/llm';
import { fakeReply } from '@agentic-dasher/llm/testing';
import { UNKNOWN_CAPABILITIES } from '@agentic-dasher/shared';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createRuntime } from '../../src/runtime.ts';
import { createSecretBox } from '../../src/secrets/index.ts';
import {
  advanceBy,
  FakeClock,
  FakeTimers,
  MOST_READS_AT_ONCE,
  moveClock,
} from '../scheduler/harness.ts';
import { CA, TempDb } from '../sweep/harness.ts';

const HOUR = 3_600_000;
/** How long the model takes for each answer, in true time. */
const ANSWER_MS = 60;

let tmp: TempDb;
beforeEach(() => {
  tmp = new TempDb();
  // The time of day stands still unless a test moves it; timers and `performance.now()` are true.
  vi.useFakeTimers({ toFake: ['Date'] });
});
afterEach(() => {
  vi.useRealTimers();
  tmp.dispose();
});

/** One search whose clock is set back an hour while its model is asked: how long its rows say. */
async function lasted(clocks: { now?: () => number; monotonic?: () => number }) {
  const refuse = () =>
    Promise.reject(Object.assign(new Error('no network in tests'), { code: 'ENOTFOUND' }));
  let asked = 0;
  const rt = createRuntime({
    db: tmp.db,
    dataDir: tmp.dir,
    secrets: createSecretBox(new Uint8Array(32).fill(7)),
    market: () => CA,
    robotsMode: () => 'ignore',
    ...clocks,
    network: { open: () => ({ lookup: refuse, exchange: refuse }) },
    search: {
      endpointFor: (role) =>
        role !== 'planner'
          ? null
          : {
              adapter: {
                wire: 'anthropic_messages',
                call: async () => {
                  asked += 1;
                  if (asked === 1) vi.setSystemTime(Date.now() - HOUR);
                  await new Promise((resolve) => setTimeout(resolve, ANSWER_MS));
                  return { ok: true, reply: fakeReply('not an answer') };
                },
              },
              endpoint: {
                baseUrl: 'https://api.example.test/v1',
                model: 'scripted',
                key: new EndpointKey('sk-set-back-key-0001'),
                capabilities: UNKNOWN_CAPABILITIES,
              },
              role,
              prices: null,
              pricesIncomplete: true,
              breaker: { isOpen: () => false, recordSuccess: () => {}, recordFailure: () => {} },
            },
    },
    jobs: () => [],
    onError: () => {},
  });
  try {
    const started = rt.search.start({ input: 'crew sock', origin: 'user' });
    if (!started.ok) throw new Error(started.code);
    await rt.search.settled(started.searchRunId);
  } finally {
    await rt.stop();
  }
  expect(asked).toBeGreaterThan(0);
  const [search] = tmp.db.orm.select().from(schema.searchRun).all();
  const [run] = tmp.db.orm.select().from(schema.run).all();
  const between = (from?: string | null, to?: string | null) =>
    Date.parse(to as string) - Date.parse(from as string);
  return {
    search: between(search?.createdAt, search?.endedAt),
    run: between(run?.startedAt, run?.endedAt),
  };
}

it('the machine’s clock goes on by true time when it is set back', async () => {
  const { search, run } = await lasted({});
  // A timer may fire a millisecond early by `performance.now()`.
  expect(run).toBeGreaterThanOrEqual(ANSWER_MS - 2);
  expect(search).toBeGreaterThanOrEqual(run);
});

it('another clock that names no monotone source is held at its last value', async () => {
  expect(await lasted({ now: () => Date.now() })).toEqual({ search: 0, run: 0 });
});

it('another clock goes on by the source it names', async () => {
  let tick = 0;
  const { search, run } = await lasted({ now: () => Date.now(), monotonic: () => tick++ * 1_000 });
  expect(run).toBeGreaterThanOrEqual(1_000);
  expect(search).toBeGreaterThanOrEqual(run);
});

it('a job’s run has its deadline by the source the runtime is given (P2-S13b)', async () => {
  const clock = new FakeClock('2026-11-17T09:30:00.000Z', MOST_READS_AT_ONCE);
  const timers = new FakeTimers(clock);
  const MIN = 60_000;
  let ended: AbortSignal | undefined;
  const rt = createRuntime({
    db: tmp.db,
    dataDir: tmp.dir,
    secrets: createSecretBox(new Uint8Array(32).fill(7)),
    market: () => CA,
    robotsMode: () => 'ignore',
    now: clock.now,
    monotonic: clock.monotonic,
    scheduler: { timers, probe: async () => false },
    jobs: () => [
      {
        name: 'hangs',
        cron: '0 0 1 1 *',
        deadlineMs: 10 * MIN,
        networkGate: false,
        handler: ({ signal }) => {
          ended = signal;
          return new Promise(() => {});
        },
      },
    ],
    onError: () => {},
  });
  rt.start();
  await advanceBy(clock, [timers], MIN);
  moveClock(clock, [timers], -HOUR);
  await advanceBy(clock, [timers], 9 * MIN - 1_000);
  expect(ended?.aborted).toBe(false);
  await advanceBy(clock, [timers], 1_000);
  expect(ended?.aborted).toBe(true);
  const stopping = rt.stop();
  await advanceBy(clock, [timers], 10_000);
  await stopping;
});
