// P2-H4: a health probe's run names its endpoint for the life of its row, whatever closes it, since
// the probes of a day are counted by it; a run given none names none.
import { afterEach, beforeEach, expect, it } from 'vitest';
import { closeAbandonedRuns, INTERRUPTED, RunsProcess } from '../../src/runs/index.ts';
import {
  iso,
  runRows,
  startedRun,
  store,
  T0,
  tempDatabase,
  toolStep,
  ZERO_PROGRESS,
} from './harness.ts';

let temp: ReturnType<typeof tempDatabase>;
beforeEach(() => {
  temp = tempDatabase();
});
afterEach(() => temp.cleanup());

const ABOUT = { endpoint: `1:${iso(T0)}` };
const END = { ...ZERO_PROGRESS, status: 'completed' as const, endedAt: iso(T0 + 5) };
const detail = () => runRows(temp.db)[0]?.detail;

it('is kept while the run goes on and when it ends', () => {
  const s = store(temp.db, new RunsProcess('p'), { now: () => T0 });
  const id = s.insertRun(startedRun(T0), ABOUT);
  expect(detail()).toEqual({ ...ABOUT, instance: 'p', heartbeatAt: iso(T0) });
  s.insertStep(id, toolStep(0), ZERO_PROGRESS);
  s.heartbeat();
  expect(detail()).toMatchObject(ABOUT);
  s.endRun(id, END);
  expect(detail()).toEqual(ABOUT);
});

it('is kept when the repair closes the run, and when its process takes it back', () => {
  let now = T0;
  const s = store(temp.db, new RunsProcess('p'), { now: () => now });
  const id = s.insertRun(startedRun(T0), ABOUT);
  now = T0 + 3_600_000;
  const other = new RunsProcess('q');
  expect(closeAbandonedRuns({ db: temp.db, now: () => now, process: other }).closed).toEqual([id]);
  expect(detail()).toMatchObject({ ...ABOUT, error: INTERRUPTED });
  s.insertStep(id, toolStep(0), ZERO_PROGRESS);
  expect(runRows(temp.db)[0]?.status).toBe('running');
  expect(detail()).toMatchObject(ABOUT);
  s.endRun(id, { ...END, endedAt: iso(now) });
  expect(detail()).toMatchObject({ ...ABOUT, interrupted: { closedAt: iso(now) } });
});

it('is not there for a run given none', () => {
  const s = store(temp.db, new RunsProcess('p'), { now: () => T0 });
  s.endRun(s.insertRun(startedRun(T0)), END);
  expect(detail()).toBeNull();
});
