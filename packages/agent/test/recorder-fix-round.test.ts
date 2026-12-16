// The fix round on the review of PR 77 (P2-H1), the recorder's part:
// - 2: once the steps have stopped for a full queue, what waits (the run row, then the steps, in
//   order) is still written with every later event; no new step is queued.
// - 3: a payload nested deeper than PAYLOAD_MAX_DEPTH is bounded by the recorder itself, without
//   recursion, before anything recursive reads it: stored as the truncation marker, and the steps
//   go on.
// - 4: the pending list stops a pass at the first end still waiting, and retries on its own every
//   PENDING_ENDS_RETRY_MS while it holds any end.
// - 5: an event the recorder cannot turn into a write queues no further step and drops nothing
//   that waits.
// - 7: the refusal of a short secret does not state the key's length.
// - 8: at the run's end, a step write failing with an error that is not a busy lock still goes on
//   to the end.
import { EndpointKey, type JsonObject, toolCall } from '@agentic-dasher/llm';
import { FakeAdapter, fakeReply } from '@agentic-dasher/llm/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  isTruncatedPayload,
  jsonText,
  type NewRun,
  type NewStep,
  PAYLOAD_LIMIT_BYTES,
  PAYLOAD_MAX_DEPTH,
  PENDING_ENDS_MAX_AGE_MS,
  PENDING_ENDS_RETRY_MS,
  type PendingRunEnd,
  PendingRunEnds,
  type PendingTimer,
  payloadDepthWithin,
  RECORDER_QUEUE_MAX_STEPS,
  type RecorderFailure,
  type RunEnd,
  type RunEvent,
  type RunProgress,
  type RunStore,
  RunStoreBusyError,
  recordRun,
  runAgent,
} from '../src/index.ts';
import { MemoryRunStore } from '../src/testing.ts';
import { agentOptions, callEcho, drive, endpointFor, useFakeClock } from './helpers.ts';

beforeEach(useFakeClock);
afterEach(() => {
  vi.useRealTimers();
});

/** A store error carrying an SQLite-style code. */
function coded(message: string, code: string): Error {
  return Object.assign(new Error(message), { code });
}

/** A memory store whose writes can be made busy, or fail once, by operation. */
class SwitchStore implements RunStore {
  readonly inner = new MemoryRunStore();
  readonly log: string[] = [];
  busy = false;
  readonly failOnce = new Map<string, Error>();
  insertRun(run: NewRun): number {
    this.#check('insert_run');
    const id = this.inner.insertRun(run);
    this.log.push('insert_run');
    return id;
  }
  insertStep(runId: number, step: NewStep, progress: RunProgress): void {
    this.#check(`insert_step:${step.index}`);
    this.inner.insertStep(runId, step, progress);
    this.log.push(`insert_step:${step.index}`);
  }
  endRun(runId: number, end: RunEnd): void {
    this.#check('end_run');
    this.inner.endRun(runId, end);
    this.log.push(`end_run:${end.status}`);
  }
  release(runId: number): void {
    this.log.push(`release:${runId}`);
  }
  #check(op: string): void {
    const error = this.failOnce.get(op);
    if (error !== undefined) {
      this.failOnce.delete(op);
      this.log.push(`error:${op}`);
      throw error;
    }
    if (this.busy) {
      this.log.push(`busy:${op}`);
      throw new RunStoreBusyError(`the lock was not free for ${op}`);
    }
  }
}

function recorderFor(store: RunStore, secrets: EndpointKey[] = []) {
  const failures: RecorderFailure[] = [];
  const pending = new PendingRunEnds();
  const recorder = recordRun({
    store,
    profileId: 1,
    secrets,
    pendingEnds: pending,
    onStoreError: (f) => failures.push(f),
  });
  return { recorder, failures, pending };
}

const SCRIPT = () => [
  { reply: callEcho('c1', 'a') },
  { reply: callEcho('c2', 'b') },
  { reply: fakeReply('done') },
];

/** The events of a clean run of SCRIPT: 5 steps (chat, tool, chat, tool, chat). */
async function scriptEvents(): Promise<RunEvent[]> {
  const events: RunEvent[] = [];
  await drive(
    runAgent(
      agentOptions(endpointFor(new FakeAdapter(SCRIPT())), { onEvent: (e) => events.push(e) }),
    ),
  );
  return events;
}

const stepIndexes = (store: SwitchStore) =>
  store.inner.getRun(1)?.steps.map((s) => s.index) ?? null;

describe('2: after the steps stop for a full queue, what waits is still written', () => {
  it('busy from the start, 65 steps, the lock frees: the next event writes the row and the 64 steps', async () => {
    const store = new SwitchStore();
    store.busy = true;
    const { recorder, failures } = recorderFor(store);
    // One reply calling echo 70 times, then the answer: steps 0 (chat), 1..70 (tools), 71 (chat).
    const calls = Array.from({ length: 70 }, (_, i) =>
      toolCall(`c${i}`, 'echo', JSON.stringify({ text: `t${i}` })),
    );
    const fake = new FakeAdapter([{ reply: fakeReply(calls) }, { reply: fakeReply('done') }]);
    let freedAt: number | null = null;
    let afterNext: { kind: string; steps: number[] | null } | null = null;
    const result = await drive(
      runAgent(
        agentOptions(endpointFor(fake), {
          onEvent: (event) => {
            recorder.onEvent(event);
            if (freedAt !== null && afterNext === null) {
              afterNext = { kind: event.type, steps: stepIndexes(store) };
            }
            // The 65th step (index 64) overflowed the queue; then the lock frees.
            if (event.type === 'tool_call' && event.index === RECORDER_QUEUE_MAX_STEPS) {
              expect(failures).toHaveLength(1);
              expect(store.inner.listRuns().runs).toHaveLength(0);
              store.busy = false;
              freedAt = event.index;
            }
          },
        }),
      ),
    );
    expect(result.turns).toBe(2);
    // The very next event, whatever it is (here the next tool call), wrote the run row and the 64
    // steps that waited.
    expect(afterNext).toEqual({
      kind: expect.any(String),
      steps: Array.from({ length: RECORDER_QUEUE_MAX_STEPS }, (_, i) => i),
    });
    const stored = store.inner.getRun(1);
    // Every later step was counted only.
    expect(stored?.steps.map((s) => s.index)).toEqual(
      Array.from({ length: RECORDER_QUEUE_MAX_STEPS }, (_, i) => i),
    );
    expect(stored?.record).toMatchObject({ status: 'completed', turns: 2, cost: result.cost });
    // 72 steps seen, 64 stored.
    expect(stored?.stepsNotRecorded).toEqual({ count: 72 - 64, error: 'RunStoreBusyError' });
    expect(failures).toEqual([expect.objectContaining({ operation: 'insert_step', runId: null })]);
  });
});

describe('3: a payload nested too deep', () => {
  const nest = (depth: number) => `${'['.repeat(depth)}${']'.repeat(depth)}`;

  it.each([1000, 3000])(
    'tool arguments %i deep: the step carrying them is the marker, the next is stored, no step lost',
    async (depth) => {
      const store = new SwitchStore();
      const SECRET = 'sk-test-DEEPKEY0123456789';
      const { recorder, failures } = recorderFor(store, [new EndpointKey(SECRET)]);
      // A parsed call this deep is what no adapter gives since P2-H2 (`toolCall` keeps arguments
      // deeper than MODEL_VALUE_MAX_DEPTH unparsed); it is built by hand here, so the recorder's
      // own bound, the second line, is still tested.
      const raw = `{"text":"${SECRET}","d":${nest(depth)}}`;
      const deepCall = {
        type: 'tool_call',
        id: 'c1',
        name: 'echo',
        rawArguments: raw,
        argumentsParsed: true,
        arguments: JSON.parse(raw) as JsonObject,
      } as const;
      const fake = new FakeAdapter([
        { reply: fakeReply([deepCall]) },
        { reply: fakeReply('done') },
      ]);
      await drive(runAgent(agentOptions(endpointFor(fake), { onEvent: recorder.onEvent })));
      const stored = store.inner.getRun(1);
      expect(failures).toEqual([]);
      expect(stored?.stepsNotRecorded).toBeUndefined();
      expect(stored?.record.status).toBe('completed');
      const [call, tool, answer] = stored?.steps ?? [];
      expect(stored?.steps.map((s) => s.index)).toEqual([0, 1, 2]);
      // The model call whose reply holds the call: the marker, whole within the payload limit.
      expect(isTruncatedPayload(call?.payload)).toBe(true);
      expect(call?.payload).toMatchObject({ truncated: true, limit: PAYLOAD_LIMIT_BYTES });
      // The tool step keeps the arguments as text: stored as it is.
      expect(isTruncatedPayload(tool?.payload)).toBe(false);
      expect(tool?.payload).toMatchObject({ name: 'echo' });
      // The next model call carries the transcript, so the call again: the marker too.
      expect(isTruncatedPayload(answer?.payload)).toBe(true);
      // The marker's head is the payload's JSON text, scrubbed of the key.
      const head = (call?.payload as { head?: string } | undefined)?.head ?? '';
      expect(head.startsWith('{"request":')).toBe(true);
      expect(head).toContain('[REDACTED]');
      expect(JSON.stringify(stored)).not.toContain('DEEPKEY');
    },
  );

  it(`a payload at most ${PAYLOAD_MAX_DEPTH} deep is stored as it is`, async () => {
    const store = new SwitchStore();
    const { recorder, failures } = recorderFor(store);
    // A ladder answer at the extractor's own bound (64 levels in all) is stored whole.
    const fake = new FakeAdapter([
      { reply: fakeReply([toolCall('c1', 'echo', `{"text":"a","d":${nest(63)}}`)]) },
      { reply: fakeReply('done') },
    ]);
    await drive(runAgent(agentOptions(endpointFor(fake), { onEvent: recorder.onEvent })));
    expect(failures).toEqual([]);
    const steps = store.inner.getRun(1)?.steps ?? [];
    expect(steps).toHaveLength(3);
    for (const s of steps) expect(isTruncatedPayload(s.payload), String(s.index)).toBe(false);
  });
});

describe('3: the loops that bound a payload', () => {
  it('jsonText writes what JSON.stringify writes, at any depth', () => {
    const values: unknown[] = [
      { request: { messages: [{ role: 'user', content: [{ type: 'text', text: 'a"b\\c\n' }] }] } },
      [1, -0, 1.5e-7, Number.NaN, Number.POSITIVE_INFINITY, null, true, false, 'x'],
      [undefined, () => 1, Symbol('s')],
      { a: undefined, b: () => 1, c: Symbol('s'), d: 1, e: [], f: {} },
      { key: new EndpointKey('sk-test-0123456789'), at: new Date(0) },
      { __proto__: null, z: 1 },
      JSON.parse('{"__proto__": {"x": 1}, "y": [{"\u2028": "\ud800"}]}'),
      '\u0000 and \u2028',
      42,
    ];
    for (const v of values) expect(jsonText(v), String(JSON.stringify(v))).toBe(JSON.stringify(v));
    let deep: unknown = 'leaf';
    for (let i = 0; i < 100_000; i++) deep = i % 2 ? [deep] : { a: deep };
    const text = jsonText(deep);
    // `"leaf"`, then 50,000 of `[` `]` and 50,000 of `{"a":` `}`.
    expect(text.length).toBe(6 + 50_000 * 2 + 50_000 * 6);
    expect(text.startsWith('[{"a":[{"a":')).toBe(true);
    expect(jsonText({ a: 'sk-1', b: ['sk-1'], 'sk-1': 1 }, (t) => t.replace('sk-1', '#'))).toBe(
      '{"a":"#","b":["#"],"#":1}',
    );
    const cyclic: Record<string, unknown> = { a: 1 };
    cyclic.self = { back: cyclic };
    expect(() => jsonText(cyclic)).toThrow(TypeError);
    // The same object twice, not inside itself, is no cycle.
    const shared = { s: 1 };
    expect(jsonText([shared, shared])).toBe('[{"s":1},{"s":1}]');
  });

  it('payloadDepthWithin counts as the extractor does, by a loop', () => {
    expect(payloadDepthWithin('x', 0)).toBe(true);
    expect(payloadDepthWithin([], 0)).toBe(false);
    expect(payloadDepthWithin([[1]], 2)).toBe(true);
    expect(payloadDepthWithin([[1]], 1)).toBe(false);
    let deep: unknown = 1;
    for (let i = 0; i < 100_000; i++) deep = [deep];
    expect(payloadDepthWithin(deep, PAYLOAD_MAX_DEPTH)).toBe(false);
    const cyclic: unknown[] = [];
    cyclic.push(cyclic);
    expect(payloadDepthWithin(cyclic, PAYLOAD_MAX_DEPTH)).toBe(false);
  });
});

/** A timer for a pending list: what is set waits here until the test fires it. */
class ManualTimer implements PendingTimer {
  readonly waiting = new Map<number, { fn: () => void; ms: number }>();
  sets = 0;
  #next = 1;
  set(fn: () => void, ms: number): unknown {
    this.sets += 1;
    const handle = this.#next++;
    this.waiting.set(handle, { fn, ms });
    return handle;
  }
  clear(handle: unknown): void {
    this.waiting.delete(handle as number);
  }
  /** Fires every timer set so far. */
  fire(): void {
    const due = [...this.waiting.entries()];
    for (const [handle, { fn }] of due) {
      this.waiting.delete(handle);
      fn();
    }
  }
}

/** Ends that share one database lock; each attempt is logged. */
function lockedEnds(n: number) {
  const lock = { held: true };
  const log: string[] = [];
  const ends: PendingRunEnd[] = Array.from({ length: n }, (_, i) => ({
    attempt: () => {
      log.push(`attempt:${i}`);
      if (lock.held) return 'waiting';
      log.push(`written:${i}`);
      return 'written';
    },
    drop: () => log.push(`drop:${i}`),
  }));
  return { lock, log, ends };
}

describe('4: the pending list', () => {
  it('stops a pass at the first end still waiting: one attempt for 3 ends, all kept in order', () => {
    const timer = new ManualTimer();
    const pending = new PendingRunEnds(50, timer);
    const { lock, log, ends } = lockedEnds(3);
    for (const end of ends) pending.add(end);
    expect(pending.writeAll()).toEqual({ written: 0, waiting: 3 });
    expect(log).toEqual(['attempt:0']);
    expect(pending.size).toBe(3);
    // The lock frees: the next timer pass writes all three, in order, and no timer remains.
    lock.held = false;
    expect([...timer.waiting.values()].map((t) => t.ms)).toEqual([PENDING_ENDS_RETRY_MS]);
    timer.fire();
    expect(log.slice(1)).toEqual([
      'attempt:0',
      'written:0',
      'attempt:1',
      'written:1',
      'attempt:2',
      'written:2',
    ]);
    expect(pending.size).toBe(0);
    expect(timer.waiting.size).toBe(0);
  });

  it('an end added to an empty list arms exactly one timer; none while the list is empty', () => {
    const timer = new ManualTimer();
    const pending = new PendingRunEnds(50, timer);
    expect(timer.sets).toBe(0);
    const { lock, ends } = lockedEnds(3);
    pending.add(ends[0] as PendingRunEnd);
    expect(timer.sets).toBe(1);
    pending.add(ends[1] as PendingRunEnd);
    pending.add(ends[2] as PendingRunEnd);
    expect(timer.sets).toBe(1);
    expect(timer.waiting.size).toBe(1);
    // Still held: the pass keeps them and sets the next timer.
    timer.fire();
    expect(pending.size).toBe(3);
    expect(timer.sets).toBe(2);
    expect(timer.waiting.size).toBe(1);
    // The job writes the list first and empties it: the timer is cleared.
    lock.held = false;
    expect(pending.writeAll()).toEqual({ written: 3, waiting: 0 });
    expect(timer.waiting.size).toBe(0);
  });

  it('by default, on an unref timer, retries every 30 s: a recorder end is written with no job', async () => {
    const store = new SwitchStore();
    store.busy = true;
    const { recorder, pending } = recorderFor(store);
    await drive(
      runAgent(agentOptions(endpointFor(new FakeAdapter(SCRIPT())), { onEvent: recorder.onEvent })),
    );
    await vi.advanceTimersByTimeAsync(31_000);
    expect(pending.size).toBe(1);
    store.busy = false;
    await vi.advanceTimersByTimeAsync(PENDING_ENDS_RETRY_MS);
    expect(pending.size).toBe(0);
    expect(store.inner.getRun(1)?.record.status).toBe('completed');
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('5: an event the recorder cannot turn into a write', () => {
  it('queues no further step and drops nothing that waits', async () => {
    const events = await scriptEvents();
    const store = new SwitchStore();
    store.busy = true;
    const { recorder, failures } = recorderFor(store);
    for (const event of events) {
      // Step 2 cannot be folded (its start is no time); steps 0 and 1 wait for the lock.
      const broken =
        event.type === 'model_call' && event.index === 2
          ? { ...event, startedAt: Number.NaN }
          : event;
      recorder.onEvent(broken);
      if (event.type === 'model_call' && event.index === 2) store.busy = false;
    }
    await vi.advanceTimersByTimeAsync(0);
    const stored = store.inner.getRun(1);
    expect(stored?.steps.map((s) => s.index)).toEqual([0, 1]);
    expect(stored?.record.status).toBe('completed');
    expect(stored?.stepsNotRecorded).toEqual({ count: 3, error: 'RangeError' });
    expect(failures).toEqual([expect.objectContaining({ operation: 'insert_step' })]);
  });
});

describe('7: a short secret', () => {
  it('is refused without stating its length', () => {
    const store = new MemoryRunStore();
    for (const short of ['the', 'a.b', 'abcdefg', 'abcd']) {
      let message = '';
      try {
        recordRun({ store, profileId: 1, secrets: [new EndpointKey(short)] });
      } catch (error) {
        expect(error).toBeInstanceOf(RangeError);
        message = (error as Error).message;
      }
      expect(message).not.toBe('');
      expect(message, short).not.toMatch(new RegExp(`\\b${short.length}\\b`));
    }
  });
});

describe('8: at the run end, a step write that fails with an error that is not a busy lock', () => {
  it('stops the steps, and the end is still written', async () => {
    const store = new SwitchStore();
    store.busy = true;
    const { recorder, failures } = recorderFor(store);
    const result = await drive(
      runAgent(
        agentOptions(endpointFor(new FakeAdapter(SCRIPT())), {
          onEvent: (event) => {
            if (event.type === 'run_ended') {
              store.busy = false;
              store.failOnce.set('insert_step:1', coded('disk full', 'SQLITE_FULL'));
            }
            recorder.onEvent(event);
          },
        }),
      ),
    );
    expect(store.log.filter((l) => !l.startsWith('busy'))).toEqual([
      'insert_run',
      'insert_step:0',
      'error:insert_step:1',
      'end_run:completed',
    ]);
    const stored = store.inner.getRun(1);
    expect(stored?.record).toMatchObject({ status: 'completed', turns: 3, cost: result.cost });
    expect(stored?.steps.map((s) => s.index)).toEqual([0]);
    expect(stored?.stepsNotRecorded).toEqual({ count: 4, error: 'SQLITE_FULL' });
    expect(failures).toEqual([expect.objectContaining({ operation: 'insert_step', runId: 1 })]);
  });
});

// ---- P2-H2: the lows of PR 77's review ----

describe('P2-H2 (2): after a queue overflow, a later error that is not a busy lock', () => {
  it('is reported as it would be without the overflow, and the run row names it', async () => {
    const store = new SwitchStore();
    store.busy = true;
    const { recorder, failures } = recorderFor(store);
    const calls = Array.from({ length: 70 }, (_, i) =>
      toolCall(`c${i}`, 'echo', JSON.stringify({ text: `t${i}` })),
    );
    const fake = new FakeAdapter([{ reply: fakeReply(calls) }, { reply: fakeReply('done') }]);
    await drive(
      runAgent(
        agentOptions(endpointFor(fake), {
          onEvent: (event) => {
            recorder.onEvent(event);
            // The 65th step overflowed the queue; then the lock frees, and step 3's write fails.
            if (event.type === 'tool_call' && event.index === RECORDER_QUEUE_MAX_STEPS) {
              store.busy = false;
              store.failOnce.set('insert_step:3', coded('disk full', 'SQLITE_FULL'));
            }
          },
        }),
      ),
    );
    const stored = store.inner.getRun(1);
    expect(stored?.steps.map((s) => s.index)).toEqual([0, 1, 2]);
    expect(stored?.record.status).toBe('completed');
    expect(stored?.stepsNotRecorded).toEqual({ count: 72 - 3, error: 'SQLITE_FULL' });
    expect(failures).toEqual([
      expect.objectContaining({ operation: 'insert_step', runId: null }),
      expect.objectContaining({ operation: 'insert_step', runId: 1 }),
    ]);
    expect((failures[1]?.error as { code?: string } | undefined)?.code).toBe('SQLITE_FULL');
  });

  it('a later busy lock after the overflow is not reported again', async () => {
    const store = new SwitchStore();
    store.busy = true;
    const { recorder, failures } = recorderFor(store);
    const calls = Array.from({ length: 70 }, (_, i) =>
      toolCall(`c${i}`, 'echo', JSON.stringify({ text: `t${i}` })),
    );
    const fake = new FakeAdapter([{ reply: fakeReply(calls) }, { reply: fakeReply('done') }]);
    await drive(runAgent(agentOptions(endpointFor(fake), { onEvent: recorder.onEvent })));
    await vi.advanceTimersByTimeAsync(31_000);
    expect(failures).toEqual([expect.objectContaining({ operation: 'insert_step', runId: null })]);
  });
});

describe('P2-H2 (3): the pending list gives up an old end, and stops', () => {
  it(`an end that has waited ${PENDING_ENDS_MAX_AGE_MS} ms is given up once, unattempted; the timer is cleared`, () => {
    const timer = new ManualTimer();
    let now = 0;
    const pending = new PendingRunEnds(50, timer, () => now);
    const { log, ends } = lockedEnds(2);
    pending.add(ends[0] as PendingRunEnd);
    now = 1000;
    pending.add(ends[1] as PendingRunEnd);
    now = PENDING_ENDS_MAX_AGE_MS - 1;
    expect(pending.writeAll()).toEqual({ written: 0, waiting: 2 });
    expect(log).toEqual(['attempt:0']);
    now = PENDING_ENDS_MAX_AGE_MS;
    expect(pending.writeAll()).toEqual({ written: 0, waiting: 1 });
    expect(log.slice(1)).toEqual(['drop:0', 'attempt:1']);
    now = PENDING_ENDS_MAX_AGE_MS + 1000;
    expect(() => pending.writeAll()).not.toThrow();
    expect(log.slice(3)).toEqual(['drop:1']);
    expect(pending.size).toBe(0);
    expect(timer.waiting.size).toBe(0);
  });

  it('a drop that throws on an old end reaches no caller', () => {
    const timer = new ManualTimer();
    let now = 0;
    const pending = new PendingRunEnds(50, timer, () => now);
    pending.add({
      attempt: () => 'waiting',
      drop: () => {
        throw new Error('boom');
      },
    });
    now = PENDING_ENDS_MAX_AGE_MS;
    expect(pending.writeAll()).toEqual({ written: 0, waiting: 0 });
    expect(timer.waiting.size).toBe(0);
  });

  it('through a recorder: the end given up after an hour is reported once, the run released', async () => {
    const store = new SwitchStore();
    store.busy = true;
    const { recorder, failures, pending } = recorderFor(store);
    await drive(
      runAgent(agentOptions(endpointFor(new FakeAdapter(SCRIPT())), { onEvent: recorder.onEvent })),
    );
    await vi.advanceTimersByTimeAsync(31_000);
    expect(pending.size).toBe(1);
    // The steps that waited were given up at the hand-off (one report).
    expect(failures.map((f) => f.operation)).toEqual(['insert_step']);
    await vi.advanceTimersByTimeAsync(PENDING_ENDS_MAX_AGE_MS);
    expect(pending.size).toBe(0);
    // One more report, the end's, once.
    expect(failures.map((f) => f.operation)).toEqual(['insert_step', 'end_run']);
    expect(String((failures[1]?.error as Error | undefined)?.message)).toContain('60 minutes');
    expect(vi.getTimerCount()).toBe(0);
  });

  it('stop clears the timer, sets none again, and tries nothing', () => {
    const timer = new ManualTimer();
    const pending = new PendingRunEnds(50, timer);
    const { log, ends } = lockedEnds(2);
    pending.add(ends[0] as PendingRunEnd);
    expect(timer.waiting.size).toBe(1);
    pending.stop();
    expect(timer.waiting.size).toBe(0);
    pending.add(ends[1] as PendingRunEnd);
    expect(timer.sets).toBe(1);
    expect(timer.waiting.size).toBe(0);
    expect(pending.writeAll()).toEqual({ written: 0, waiting: 2 });
    expect(log).toEqual([]);
  });
});

describe('P2-H2 (4): bounds at their edges', () => {
  /** The depth of a value, by a loop (`[[1]]` is 2). */
  function depthOf(value: unknown): number {
    let max = 0;
    const stack: [unknown, number][] = [[value, 0]];
    for (let next = stack.pop(); next !== undefined; next = stack.pop()) {
      const [v, d] = next;
      if (typeof v !== 'object' || v === null) continue;
      max = Math.max(max, d + 1);
      for (const child of Object.values(v)) stack.push([child, d + 1]);
    }
    return max;
  }

  /** A run whose first reply holds a parsed call (built by hand) with `d` nested `depth` deep. */
  async function firstStep(depth: number) {
    const raw = `{"text":"a","d":${'['.repeat(depth)}${']'.repeat(depth)}}`;
    const call = {
      type: 'tool_call',
      id: 'c1',
      name: 'echo',
      rawArguments: raw,
      argumentsParsed: true,
      arguments: JSON.parse(raw) as JsonObject,
    } as const;
    const store = new SwitchStore();
    const { recorder } = recorderFor(store);
    const events: RunEvent[] = [];
    const fake = new FakeAdapter([{ reply: fakeReply([call]) }, { reply: fakeReply('done') }]);
    await drive(
      runAgent(
        agentOptions(endpointFor(fake), {
          onEvent: (e) => {
            events.push(e);
            recorder.onEvent(e);
          },
        }),
      ),
    );
    const first = events.find((e) => e.type === 'model_call');
    if (first?.type !== 'model_call') throw new Error('no model call');
    const source = { request: first.request, attempts: first.attempts };
    return { sourceDepth: depthOf(source), step: store.inner.getRun(1)?.steps[0] };
  }

  it(`a model call payload exactly ${PAYLOAD_MAX_DEPTH} deep is kept, ${PAYLOAD_MAX_DEPTH + 1} is the marker`, async () => {
    const probe = await firstStep(10);
    const offset = probe.sourceDepth - 10;
    const at = await firstStep(PAYLOAD_MAX_DEPTH - offset);
    expect(at.sourceDepth).toBe(PAYLOAD_MAX_DEPTH);
    expect(isTruncatedPayload(at.step?.payload)).toBe(false);
    const over = await firstStep(PAYLOAD_MAX_DEPTH + 1 - offset);
    expect(over.sourceDepth).toBe(PAYLOAD_MAX_DEPTH + 1);
    expect(isTruncatedPayload(over.step?.payload)).toBe(true);
  });

  it("the pending list's default timer is unref'd: a process with a waiting end can exit", () => {
    vi.useRealTimers();
    const set = vi.spyOn(globalThis, 'setTimeout');
    try {
      const pending = new PendingRunEnds();
      let held = true;
      pending.add({ attempt: () => (held ? 'waiting' : 'written'), drop: () => {} });
      const handle = set.mock.results.at(-1)?.value as { hasRef(): boolean };
      expect(handle.hasRef()).toBe(false);
      held = false;
      expect(pending.writeAll()).toEqual({ written: 1, waiting: 0 });
    } finally {
      set.mockRestore();
    }
  });
});
