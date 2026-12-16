// A RunStore and RunReader in memory, for tests and stored-run replay: the same rules as the SQLite
// store (apps/server/src/runs) that the shared schemas can state. Every row is parsed with the
// shared RunRecord and RunStep before it is kept, and reads return copies.

import type { JsonValue } from '@agentic-dasher/llm';
import { RunRecord, RunStep } from '@agentic-dasher/shared';
import { boundPayload } from './payload.ts';
import {
  type ListedRun,
  type NewRun,
  type NewStep,
  pageLimit,
  type RunEnd,
  type RunPage,
  type RunProgress,
  type RunQuery,
  type RunReader,
  type RunStore,
  type StepsNotRecorded,
  type StoredRun,
} from './store.ts';

interface Kept {
  record: RunRecord;
  readonly steps: RunStep[];
  endReason: string | null;
  notRecorded: StepsNotRecorded | null;
}

const notRecordedOf = (k: Kept) =>
  k.notRecorded === null ? {} : { stepsNotRecorded: { ...k.notRecorded } };

export class MemoryRunStore implements RunStore, RunReader {
  readonly #runs = new Map<number, Kept>();
  #nextRun = 1;
  #nextStep = 1;

  insertRun(run: NewRun): number {
    if (run.status !== 'running' || run.endedAt !== null) {
      throw new Error('MemoryRunStore: a run is inserted as it starts, running');
    }
    const id = this.#nextRun;
    const record = RunRecord.parse({ ...run, id });
    this.#nextRun += 1;
    this.#runs.set(id, { record, steps: [], endReason: null, notRecorded: null });
    return id;
  }

  insertStep(runId: number, step: NewStep, progress: RunProgress): void {
    const kept = this.#running(runId);
    if (kept.steps.some((s) => s.index === step.index)) {
      throw new Error(`MemoryRunStore: run ${runId} already has a step ${step.index}`);
    }
    const id = this.#nextStep;
    const payload = boundPayload(step.payload as JsonValue | null);
    const row = RunStep.parse({ ...step, payload, id, runId, profileId: kept.record.profileId });
    const record = RunRecord.parse({ ...kept.record, ...progress });
    this.#nextStep += 1;
    kept.steps.push(row);
    kept.record = record;
  }

  endRun(runId: number, end: RunEnd): void {
    const kept = this.#running(runId);
    const { stepsNotRecorded, ...rest } = end;
    kept.record = RunRecord.parse({ ...kept.record, ...rest });
    kept.notRecorded = stepsNotRecorded === undefined ? null : { ...stepsNotRecorded };
  }

  release(_runId: number): void {}

  /** Closes a running run as `failed` with a reason, as the SQLite store's repair does. */
  abandon(runId: number, endedAt: string, reason: string): void {
    const kept = this.#running(runId);
    kept.record = RunRecord.parse({ ...kept.record, status: 'failed', endedAt });
    kept.endReason = reason;
  }

  getRun(runId: number): StoredRun | null {
    const kept = this.#runs.get(runId);
    if (kept === undefined) return null;
    const steps = [...kept.steps].sort((a, b) => a.index - b.index);
    return structuredClone({
      record: kept.record,
      steps,
      endReason: kept.endReason,
      ...notRecordedOf(kept),
    });
  }

  listRuns(query: RunQuery = {}): RunPage {
    const limit = pageLimit(query);
    const before = query.before;
    const all = [...this.#runs.values()]
      .filter((k) => query.type === undefined || k.record.type === query.type)
      .filter((k) => query.status === undefined || k.record.status === query.status)
      .filter(
        (k) =>
          before === undefined ||
          k.record.startedAt < before.startedAt ||
          (k.record.startedAt === before.startedAt && k.record.id < before.id),
      )
      .sort((a, b) =>
        a.record.startedAt === b.record.startedAt
          ? b.record.id - a.record.id
          : a.record.startedAt < b.record.startedAt
            ? 1
            : -1,
      );
    const runs: ListedRun[] = all
      .slice(0, limit)
      .map((k) =>
        structuredClone({ record: k.record, endReason: k.endReason, ...notRecordedOf(k) }),
      );
    const last = runs.at(-1);
    const next =
      all.length > limit && last !== undefined
        ? { startedAt: last.record.startedAt, id: last.record.id }
        : null;
    return { runs, next };
  }

  #running(runId: number): Kept {
    const kept = this.#runs.get(runId);
    if (kept === undefined) throw new Error(`MemoryRunStore: no run ${runId}`);
    if (kept.record.status !== 'running') {
      throw new Error(`MemoryRunStore: run ${runId} is not running`);
    }
    return kept;
  }
}
