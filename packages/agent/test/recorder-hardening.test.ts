// Hardening of the recorder after the review of its last fix round (PR 71):
// - B-1: giving up on steps never gives up on the run's own row. The run row is written at the
//   end (inserted then if it never was) with the run's real status and totals, and the count of
//   steps not stored and why; an end the 30 s of retries could not write waits on a small
//   process-wide list that the hourly run-records job writes.
// - B-5: a non-empty secret shorter than 8 characters is refused at construction.
// - B-6: a `__proto__` key in a payload is kept as data.
// - The mutants that survived the review: object keys scrubbed, the queue bound, the end's retry
//   count, a scrubbed column cut back to its length, the truncation marker within the limit.
import { EndpointKey, type JsonValue, toolCall } from '@agentic-dasher/llm';
import { FakeAdapter, fakeReply } from '@agentic-dasher/llm/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  boundPayload,
  cutText,
  type NewRun,
  type NewStep,
  PENDING_ENDS_RETRY_MS,
  PendingRunEnds,
  RECORDER_END_RETRIES,
  RECORDER_PENDING_ENDS_MAX,
  RECORDER_QUEUE_MAX_STEPS,
  type RecorderFailure,
  type RunEnd,
  type RunProgress,
  type RunStore,
  RunStoreBusyError,
  recordRun,
  runAgent,
  scrubJson,
} from '../src/index.ts';
import { MemoryRunStore } from '../src/testing.ts';
import { agentOptions, budget, callEcho, drive, endpointFor, useFakeClock } from './helpers.ts';

beforeEach(useFakeClock);
afterEach(() => {
  vi.useRealTimers();
});

/** A store error carrying an SQLite-style code. */
function coded(message: string, code: string): Error {
  return Object.assign(new Error(message), { code });
}

/** A memory store whose writes can be made busy, or fail, by operation. */
class SwitchStore implements RunStore {
  readonly inner = new MemoryRunStore();
  readonly log: string[] = [];
  /** Every write answers busy while this is true. */
  busy = false;
  /** Only these operations answer busy (`insert_run`, `insert_step`, `end_run`). */
  readonly busyOps = new Set<string>();
  /** The next write of this operation throws this error, once. */
  readonly failOnce = new Map<string, Error>();
  insertRun(run: NewRun): number {
    this.#check('insert_run');
    const id = this.inner.insertRun(run);
    this.log.push('insert_run');
    return id;
  }
  insertStep(runId: number, step: NewStep, progress: RunProgress): void {
    this.#check('insert_step', `:${step.index}`);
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
  #check(op: string, suffix = ''): void {
    const error = this.failOnce.get(`${op}${suffix}`) ?? this.failOnce.get(op);
    if (error !== undefined) {
      this.failOnce.delete(`${op}${suffix}`);
      this.failOnce.delete(op);
      this.log.push(`error:${op}${suffix}`);
      throw error;
    }
    if (this.busy || this.busyOps.has(op)) {
      this.log.push(`busy:${op}${suffix}`);
      throw new RunStoreBusyError(`the lock was not free for ${op}`);
    }
  }
}

const SCRIPT = () => [
  { reply: callEcho('c1', 'a') },
  { reply: callEcho('c2', 'b') },
  { reply: fakeReply('done') },
];

/** `turns` tool turns, then an answer: 2 × turns + 1 steps. */
const longScript = (turns: number) => [
  ...Array.from({ length: turns }, (_, i) => ({ reply: callEcho(`c${i}`, `t${i}`) })),
  { reply: fakeReply('done') },
];

function recorderFor(store: RunStore, pending = new PendingRunEnds()) {
  const failures: RecorderFailure[] = [];
  const recorder = recordRun({
    store,
    profileId: 1,
    secrets: [],
    pendingEnds: pending,
    onStoreError: (f) => failures.push(f),
  });
  return { recorder, failures, pending };
}

describe('B-1: giving up on steps never gives up on the run row', () => {
  it('a store busy from the run start: the row is written at the end, real totals, steps not stored counted', async () => {
    const store = new SwitchStore();
    store.busy = true;
    const { recorder, failures } = recorderFor(store);
    const result = await drive(
      runAgent(
        agentOptions(endpointFor(new FakeAdapter(longScript(34))), {
          budget: budget({ maxTurns: 60 }),
          onEvent: recorder.onEvent,
        }),
      ),
    );
    expect(result.turns).toBe(35);
    // Nothing yet: the lock is still taken.
    expect(store.inner.listRuns().runs).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(5_000);
    store.busy = false;
    await vi.advanceTimersByTimeAsync(1_000);
    const stored = store.inner.getRun(recorder.runId ?? 0);
    expect(stored?.record).toMatchObject({
      status: 'completed',
      turns: 35,
      cost: result.cost,
      budgetHits: [...result.budgetHits],
    });
    expect(stored?.record['gen_ai.usage.input_tokens']).toBe(
      result.usage['gen_ai.usage.input_tokens'],
    );
    // 69 steps were seen; the 64 queued were written once the lock was free.
    expect(stored?.steps.map((s) => s.index)).toEqual(
      Array.from({ length: RECORDER_QUEUE_MAX_STEPS }, (_, i) => i),
    );
    expect(stored?.stepsNotRecorded).toEqual({ count: 5, error: 'RunStoreBusyError' });
    // Reported once, when the recorder stopped queueing steps; the run was not released.
    expect(failures).toEqual([expect.objectContaining({ operation: 'insert_step', runId: null })]);
    expect(store.log.some((l) => l.startsWith('release'))).toBe(false);
  });

  it('the queue holds 64 steps, not 65: the rest are counted, and the end has the real totals', async () => {
    const store = new SwitchStore();
    const { recorder, failures } = recorderFor(store);
    const calls = Array.from({ length: 70 }, (_, i) =>
      toolCall(`c${i}`, 'echo', JSON.stringify({ text: `t${i}` })),
    );
    const fake = new FakeAdapter([{ reply: fakeReply(calls) }, { reply: fakeReply('done') }]);
    const result = await drive(
      runAgent(
        agentOptions(endpointFor(fake), {
          onEvent: (event) => {
            // The run row and step 0 are written; then the lock is taken until the run ends.
            if (event.type === 'step_started' && event.index === 1) store.busy = true;
            recorder.onEvent(event);
            if (event.type === 'run_ended') store.busy = false;
          },
        }),
      ),
    );
    await vi.advanceTimersByTimeAsync(RECORDER_END_RETRIES * 1000);
    const stored = store.inner.getRun(1);
    // Step 0, then the 64 that waited: 65 of the 72 steps.
    expect(stored?.steps.map((s) => s.index)).toEqual(Array.from({ length: 65 }, (_, i) => i));
    expect(stored?.stepsNotRecorded).toEqual({ count: 7, error: 'RunStoreBusyError' });
    expect(stored?.record).toMatchObject({ status: 'completed', turns: 2, cost: result.cost });
    expect(failures).toEqual([expect.objectContaining({ operation: 'insert_step', runId: 1 })]);
    expect(String(failures[0]?.error)).toMatch(/more than 64 steps/);
    expect(store.log.some((l) => l.startsWith('release'))).toBe(false);
  });

  it('a store error that is not a busy lock stops the steps, and the end is still written', async () => {
    const store = new SwitchStore();
    store.failOnce.set('insert_step:2', coded('disk full', 'SQLITE_FULL'));
    const { recorder, failures } = recorderFor(store);
    const result = await drive(
      runAgent(agentOptions(endpointFor(new FakeAdapter(SCRIPT())), { onEvent: recorder.onEvent })),
    );
    expect(store.log).toEqual([
      'insert_run',
      'insert_step:0',
      'insert_step:1',
      'error:insert_step:2',
      'end_run:completed',
    ]);
    const stored = store.inner.getRun(1);
    expect(stored?.record).toMatchObject({ status: 'completed', turns: 3, cost: result.cost });
    expect(stored?.steps.map((s) => s.index)).toEqual([0, 1]);
    expect(stored?.stepsNotRecorded).toEqual({ count: 3, error: 'SQLITE_FULL' });
    expect(failures).toEqual([expect.objectContaining({ operation: 'insert_step', runId: 1 })]);
    expect(recorder.failure).toEqual(failures[0]);
  });

  it('a run row that could not be inserted is inserted at the end, with the run as it ended', async () => {
    const store = new SwitchStore();
    store.failOnce.set('insert_run', coded('i/o error', 'SQLITE_IOERR'));
    const { recorder, failures } = recorderFor(store);
    const result = await drive(
      runAgent(agentOptions(endpointFor(new FakeAdapter(SCRIPT())), { onEvent: recorder.onEvent })),
    );
    expect(store.log).toEqual(['error:insert_run', 'insert_run', 'end_run:completed']);
    const stored = store.inner.getRun(recorder.runId ?? 0);
    expect(stored?.record).toMatchObject({ status: 'completed', turns: 3, cost: result.cost });
    expect(stored?.steps).toEqual([]);
    expect(stored?.stepsNotRecorded).toEqual({ count: 5, error: 'SQLITE_IOERR' });
    expect(failures).toEqual([expect.objectContaining({ operation: 'insert_run', runId: null })]);
  });

  it('an end busy past its 30 retries waits on the pending list, and is written from there', async () => {
    const store = new SwitchStore();
    store.busy = true;
    const { recorder, failures, pending } = recorderFor(store);
    const result = await drive(
      runAgent(agentOptions(endpointFor(new FakeAdapter(SCRIPT())), { onEvent: recorder.onEvent })),
    );
    const before = store.log.length;
    await vi.advanceTimersByTimeAsync((RECORDER_END_RETRIES + 1) * 1000);
    // Exactly RECORDER_END_RETRIES retries after the try at the run's end, a second apart.
    expect(store.log.slice(before).filter((l) => l.startsWith('busy'))).toHaveLength(
      RECORDER_END_RETRIES,
    );
    expect(pending.size).toBe(1);
    // Then the list's own tries, one every 30 s (fix round on PR 77).
    await vi.advanceTimersByTimeAsync(PENDING_ENDS_RETRY_MS);
    expect(store.log.slice(before).filter((l) => l.startsWith('busy'))).toHaveLength(
      RECORDER_END_RETRIES + 1,
    );
    expect(pending.size).toBe(1);
    expect(store.inner.listRuns().runs).toHaveLength(0);
    expect(store.log.some((l) => l.startsWith('release'))).toBe(false);
    // Still busy: it stays.
    expect(pending.writeAll()).toEqual({ written: 0, waiting: 1 });
    store.busy = false;
    expect(pending.writeAll()).toEqual({ written: 1, waiting: 0 });
    expect(pending.size).toBe(0);
    const stored = store.inner.getRun(recorder.runId ?? 0);
    expect(stored?.record).toMatchObject({ status: 'completed', turns: 3, cost: result.cost });
    expect(stored?.stepsNotRecorded).toEqual({ count: 5, error: 'RunStoreBusyError' });
    // The steps that waited were given up when the end was handed on: reported once.
    expect(failures).toEqual([expect.objectContaining({ operation: 'insert_step' })]);
  });

  it('an end whose row exists, busy past its retries, waits too; the steps that were written stay', async () => {
    const store = new SwitchStore();
    store.busyOps.add('end_run');
    const { recorder, failures, pending } = recorderFor(store);
    await drive(
      runAgent(agentOptions(endpointFor(new FakeAdapter(SCRIPT())), { onEvent: recorder.onEvent })),
    );
    await vi.advanceTimersByTimeAsync(60_000);
    expect(pending.size).toBe(1);
    expect(failures).toEqual([]);
    expect(store.inner.getRun(1)?.record.status).toBe('running');
    store.busyOps.clear();
    expect(pending.writeAll()).toEqual({ written: 1, waiting: 0 });
    const stored = store.inner.getRun(1);
    expect(stored?.record.status).toBe('completed');
    expect(stored?.steps).toHaveLength(5);
    expect(stored?.stepsNotRecorded).toBeUndefined();
  });

  it(`the pending list holds at most ${RECORDER_PENDING_ENDS_MAX} ends: the oldest is dropped, reported and released`, async () => {
    const pending = new PendingRunEnds();
    const runs: { store: SwitchStore; failures: RecorderFailure[] }[] = [];
    for (let i = 0; i <= RECORDER_PENDING_ENDS_MAX; i++) {
      const store = new SwitchStore();
      store.busyOps.add('end_run');
      const { recorder, failures } = recorderFor(store, pending);
      const fake = new FakeAdapter([{ reply: fakeReply('hi') }]);
      await drive(runAgent(agentOptions(endpointFor(fake), { onEvent: recorder.onEvent })));
      await vi.advanceTimersByTimeAsync(31_000);
      runs.push({ store, failures });
    }
    expect(pending.size).toBe(RECORDER_PENDING_ENDS_MAX);
    const [oldest, ...rest] = runs;
    expect(oldest?.failures).toEqual([expect.objectContaining({ operation: 'end_run', runId: 1 })]);
    expect(oldest?.failures[0]?.error).toBeInstanceOf(RunStoreBusyError);
    expect(oldest?.store.log.at(-1)).toBe('release:1');
    for (const r of rest) expect(r.failures).toEqual([]);
    for (const r of rest) r.store.busyOps.clear();
    expect(pending.writeAll()).toEqual({ written: RECORDER_PENDING_ENDS_MAX, waiting: 0 });
    for (const r of rest) expect(r.store.inner.getRun(1)?.record.status).toBe('completed');
  });

  it('an end that fails with an error that is not a busy lock is reported and released', async () => {
    const store = new SwitchStore();
    store.failOnce.set('end_run', coded('disk full', 'SQLITE_FULL'));
    const { recorder, failures, pending } = recorderFor(store);
    await drive(
      runAgent(agentOptions(endpointFor(new FakeAdapter(SCRIPT())), { onEvent: recorder.onEvent })),
    );
    expect(failures).toEqual([expect.objectContaining({ operation: 'end_run', runId: 1 })]);
    expect(store.log.at(-1)).toBe('release:1');
    expect(pending.size).toBe(0);
  });
});

describe('B-5: a short secret', () => {
  it('is refused at construction: it would blank ordinary words', () => {
    const store = new MemoryRunStore();
    for (const short of ['the', 'a.b', 'abcdefg']) {
      expect(
        () => recordRun({ store, profileId: 1, secrets: [new EndpointKey(short)] }),
        short,
      ).toThrow(RangeError);
    }
    for (const fine of [[new EndpointKey('abcdefgh')], [new EndpointKey('')], [null], []]) {
      expect(() => recordRun({ store, profileId: 1, secrets: fine })).not.toThrow();
    }
  });
});

describe('B-6: a __proto__ key in a payload', () => {
  const SECRET = 'sk-test-PROTOKEY0123456789';
  const parsed = () =>
    JSON.parse(`{"__proto__": {"x": "${SECRET}"}, "y": 1}`) as JsonValue & Record<string, unknown>;

  it('is kept as an own property, whether or not there are secrets', () => {
    for (const keys of [[new EndpointKey(SECRET)], []]) {
      const out = scrubJson(parsed(), keys) as Record<string, unknown>;
      expect(Object.hasOwn(out, '__proto__')).toBe(true);
      expect(Object.getPrototypeOf(out)).toBe(Object.prototype);
      expect(JSON.stringify(out)).toBe(
        keys.length === 0
          ? `{"__proto__":{"x":"${SECRET}"},"y":1}`
          : '{"__proto__":{"x":"[REDACTED]"},"y":1}',
      );
    }
  });
});

describe('surviving mutants of the review, closed', () => {
  const SECRET = 'sk-test-MUTANTKEY0123456789';

  it('object keys are scrubbed, nested too', () => {
    const out = scrubJson({ [SECRET]: 1, nested: [{ [`x${SECRET}`]: SECRET }] }, [
      new EndpointKey(SECRET),
    ]);
    expect(JSON.stringify(out)).not.toContain('MUTANTKEY');
    expect(out).toEqual({ '[REDACTED]': 1, nested: [{ 'x[REDACTED]': '[REDACTED]' }] });
  });

  it('a scrubbed column is cut back to its length', async () => {
    const key = 'k3y-ABCD';
    const responseId = `${'r'.repeat(192)}${key}`;
    const store = new MemoryRunStore();
    const recorder = recordRun({ store, profileId: 1, secrets: [new EndpointKey(key)] });
    const fake = new FakeAdapter([{ reply: fakeReply('hi', { responseId }) }]);
    await drive(runAgent(agentOptions(endpointFor(fake), { onEvent: recorder.onEvent })));
    expect(recorder.failure).toBeNull();
    const [step] = store.getRun(recorder.runId ?? 0)?.steps ?? [];
    const id = step?.['gen_ai.operation.name'] === 'chat' ? step['gen_ai.response.id'] : null;
    expect(id?.length).toBeLessThanOrEqual(200);
    expect(id).not.toContain(key);
    expect(id?.startsWith('r'.repeat(192))).toBe(true);
  });

  it('a truncation marker is within the limit even when its head grows most in escaping', () => {
    const limit = 2048;
    let near = 0;
    for (let q = 1; q < 400; q++) {
      const payload = { t: `${'"'.repeat(q)}${'a'.repeat(5000)}` };
      const json = JSON.stringify(payload);
      const first = {
        truncated: true,
        bytes: Buffer.byteLength(json),
        limit,
        head: cutText(json, limit - 256),
      };
      const size = Buffer.byteLength(JSON.stringify(first));
      if (size <= limit || size > limit + 64) continue;
      // The first marker tried is over the limit by at most 64 bytes: it must be cut again.
      near += 1;
      expect(Buffer.byteLength(JSON.stringify(boundPayload(payload, limit)))).toBeLessThanOrEqual(
        limit,
      );
    }
    expect(near).toBeGreaterThan(0);
  });
});
