// The harness's run records in SQLite (S§4.4 `run`, `run_step`; S§5.16): the RunStore and
// RunReader of packages/agent over the two tables, each write in one IMMEDIATE transaction, ids
// from the database. A run being recorded carries this process's instance id and a heartbeat in
// `detail_json` (migration 0011), stamped every RUN_HEARTBEAT_MS while the run is open, so the
// run-records job (job.ts) can close a run whose process died (repair.ts).
//
// The store knows nothing of the Shopify Global Catalog. Callers must not put Catalog-derived
// content into a run (S§5.3: nothing derived from the Catalog is persisted); unit P2-6c owns that
// rule. Every step payload is bounded (PAYLOAD_LIMIT_BYTES) here as well as in the recorder, so no
// caller can store an unbounded one.
import {
  boundPayload,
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
  type StoredRun,
} from '@agentic-dasher/agent';
import { type Database, schema } from '@agentic-dasher/db';
import type { JsonValue } from '@agentic-dasher/llm';
import { RunRecord, RunStep } from '@agentic-dasher/shared';
import { and, asc, desc, eq, inArray, lt, or, type SQL, sql } from 'drizzle-orm';
import { immediate } from '../scheduler/store.ts';
import { iso, type Now, nodeTimers, type Timers } from '../scheduler/time.ts';
import { RUN_HEARTBEAT_MS, type RunsProcess, THIS_PROCESS } from './process.ts';

const { run, runStep } = schema;
type RunRow = typeof run.$inferSelect;
type StepRow = typeof runStep.$inferSelect;
type Usage = Pick<RunRecord, Exclude<keyof RunProgress, 'turns' | 'budgetHits' | 'cost'>>;

/** What `detail_json` holds while a run is recorded, and once a dead process's run is closed. */
export interface RunDetail {
  readonly instance?: string;
  readonly heartbeatAt?: string;
  readonly error?: string;
}

export interface SqliteRunStoreOptions {
  readonly db: Database;
  readonly now?: Now;
  /** Timers for the heartbeat; Node's, unref'd, by default. */
  readonly timers?: Timers;
  readonly process?: RunsProcess;
  readonly heartbeatMs?: number;
  /** A heartbeat write that failed. */
  readonly onError?: (error: unknown) => void;
}

const usageColumns = (u: Usage) => ({
  inputTokens: u['gen_ai.usage.input_tokens'],
  cacheReadInputTokens: u['gen_ai.usage.cache_read.input_tokens'],
  cacheWriteInputTokens: u['gen_ai.usage.cache_write.input_tokens'],
  outputTokens: u['gen_ai.usage.output_tokens'],
  reasoningOutputTokens: u['gen_ai.usage.reasoning.output_tokens'],
});

const costColumns = (cost: RunRecord['cost']) =>
  cost.source === 'none'
    ? { costSource: 'none' as const, costNanos: null, costCurrency: null }
    : { costSource: cost.source, costNanos: cost.amountNanos, costCurrency: cost.currency };

const progressColumns = (p: RunProgress) => ({
  turns: p.turns,
  budgetHits: [...p.budgetHits],
  ...usageColumns(p),
  ...costColumns(p.cost),
});

function usageOf(r: RunRow | StepRow): Usage {
  return {
    'gen_ai.usage.input_tokens': r.inputTokens,
    'gen_ai.usage.cache_read.input_tokens': r.cacheReadInputTokens,
    'gen_ai.usage.cache_write.input_tokens': r.cacheWriteInputTokens,
    'gen_ai.usage.output_tokens': r.outputTokens,
    'gen_ai.usage.reasoning.output_tokens': r.reasoningOutputTokens,
  };
}

/** The row's cost; a known source with a null amount or currency (which the CHECKs refuse) fails the parse. */
function costOf(r: Pick<StepRow, 'costSource' | 'costNanos' | 'costCurrency'>): RunRecord['cost'] {
  if (r.costSource === null || r.costSource === 'none') return { source: 'none' };
  return {
    source: r.costSource,
    amountNanos: r.costNanos as number,
    currency: r.costCurrency as NonNullable<typeof r.costCurrency>,
  };
}

/** A run row as the shared RunRecord. */
export function toRunRecord(r: RunRow): RunRecord {
  return RunRecord.parse({
    id: r.id,
    profileId: r.profileId,
    type: r.type,
    status: r.status,
    startedAt: r.startedAt,
    endedAt: r.endedAt,
    budget: {
      maxTurns: r.maxTurns,
      deadlineMs: r.deadlineMs,
      maxInputTokens: r.maxInputTokens,
      maxSpend: { amountNanos: r.maxSpendNanos, currency: r.spendCurrency },
    },
    budgetHits: r.budgetHits,
    turns: r.turns,
    ...usageOf(r),
    cost: costOf(r),
  });
}

/** A step row as the shared RunStep. */
export function toRunStep(r: StepRow): RunStep {
  const common = {
    id: r.id,
    runId: r.runId,
    profileId: r.profileId,
    index: r.index,
    startedAt: r.startedAt,
    endedAt: r.endedAt,
    payload: r.payload ?? null,
  };
  if (r.operationName === 'execute_tool') {
    return RunStep.parse({
      'gen_ai.operation.name': 'execute_tool',
      ...common,
      'gen_ai.tool.name': r.toolName,
      'gen_ai.tool.call.id': r.toolCallId,
      refusal: r.refusal,
    });
  }
  return RunStep.parse({
    'gen_ai.operation.name': 'chat',
    ...common,
    role: r.role,
    promptVersion: r.promptVersion,
    'gen_ai.provider.name': r.providerName,
    'gen_ai.request.model': r.requestModel,
    'gen_ai.response.model': r.responseModel,
    'gen_ai.response.id': r.responseId,
    'gen_ai.response.finish_reasons': r.finishReasons,
    ...usageOf(r),
    cost: costOf(r),
  });
}

function stepColumns(runId: number, profileId: number, step: NewStep) {
  const payload = boundPayload(step.payload as JsonValue | null);
  const common = {
    runId,
    profileId,
    index: step.index,
    startedAt: step.startedAt,
    endedAt: step.endedAt,
    payload,
  };
  if (step['gen_ai.operation.name'] === 'execute_tool') {
    return {
      ...common,
      operationName: 'execute_tool' as const,
      toolName: step['gen_ai.tool.name'],
      toolCallId: step['gen_ai.tool.call.id'],
      refusal: step.refusal,
    };
  }
  return {
    ...common,
    operationName: 'chat' as const,
    role: step.role,
    promptVersion: step.promptVersion,
    providerName: step['gen_ai.provider.name'],
    requestModel: step['gen_ai.request.model'],
    responseModel: step['gen_ai.response.model'],
    responseId: step['gen_ai.response.id'],
    finishReasons: [...step['gen_ai.response.finish_reasons']],
    ...usageColumns(step),
    ...costColumns(step.cost),
  };
}

/** Why a run ended other than by the harness, from its detail. */
export function endReasonOf(r: Pick<RunRow, 'status' | 'detail'>): string | null {
  if (r.status === 'running') return null;
  const error = r.detail?.error;
  return typeof error === 'string' ? error : null;
}

export class SqliteRunStore implements RunStore, RunReader {
  readonly #db: Database;
  readonly #now: Now;
  readonly #timers: Timers;
  readonly #process: RunsProcess;
  readonly #heartbeatMs: number;
  readonly #onError: (error: unknown) => void;
  /** The runs this store opened and has not ended or released. */
  readonly #mine = new Set<number>();
  #timer: unknown = null;

  constructor(options: SqliteRunStoreOptions) {
    this.#db = options.db;
    this.#now = options.now ?? Date.now;
    this.#timers = options.timers ?? nodeTimers;
    this.#process = options.process ?? THIS_PROCESS;
    this.#heartbeatMs = options.heartbeatMs ?? RUN_HEARTBEAT_MS;
    this.#onError =
      options.onError ??
      ((error) => {
        console.error(`run heartbeat: ${error instanceof Error ? error.message : String(error)}`);
      });
  }

  get process(): RunsProcess {
    return this.#process;
  }

  insertRun(record: NewRun): number {
    if (record.status !== 'running' || record.endedAt !== null) {
      throw new Error('SqliteRunStore: a run is inserted as it starts, running');
    }
    const detail: RunDetail = { instance: this.#process.id, heartbeatAt: iso(this.#now()) };
    const id = immediate(this.#db, () => {
      const row = this.#db.orm
        .insert(run)
        .values({
          profileId: record.profileId,
          type: record.type,
          status: 'running',
          startedAt: record.startedAt,
          endedAt: null,
          maxTurns: record.budget.maxTurns,
          deadlineMs: record.budget.deadlineMs,
          maxInputTokens: record.budget.maxInputTokens,
          maxSpendNanos: record.budget.maxSpend.amountNanos,
          spendCurrency: record.budget.maxSpend.currency,
          ...progressColumns(record),
          detail: { ...detail },
        })
        .returning({ id: run.id })
        .get();
      if (row === undefined) throw new Error('SqliteRunStore: the run was not inserted');
      return row.id;
    });
    this.#open(id);
    return id;
  }

  insertStep(runId: number, step: NewStep, progress: RunProgress): void {
    immediate(this.#db, () => {
      const row = this.#runningRow(runId);
      this.#db.orm
        .insert(runStep)
        .values(stepColumns(runId, row.profileId, step))
        .run();
      this.#db.orm
        .update(run)
        .set({ ...progressColumns(progress), detail: this.#beat(row) })
        .where(eq(run.id, runId))
        .run();
    });
  }

  endRun(runId: number, end: RunEnd): void {
    try {
      immediate(this.#db, () => {
        this.#runningRow(runId);
        this.#db.orm
          .update(run)
          .set({ status: end.status, endedAt: end.endedAt, ...progressColumns(end), detail: null })
          .where(and(eq(run.id, runId), eq(run.status, 'running')))
          .run();
      });
    } finally {
      this.release(runId);
    }
  }

  release(runId: number): void {
    this.#mine.delete(runId);
    this.#process.openOn(this.#db).delete(runId);
    if (this.#mine.size === 0 && this.#timer !== null) {
      this.#timers.clearTimeout(this.#timer);
      this.#timer = null;
    }
  }

  /** Stamps the heartbeat on every run this store has open. */
  heartbeat(): void {
    const ids = [...this.#mine];
    if (ids.length === 0) return;
    this.#db.orm
      .update(run)
      .set({
        detail: sql`json_set(coalesce(${run.detail}, '{}'), '$.heartbeatAt', ${iso(this.#now())})`,
      })
      .where(and(inArray(run.id, ids), eq(run.status, 'running')))
      .run();
  }

  /** Stops the heartbeat and lets every open run go (shutdown). */
  close(): void {
    for (const id of [...this.#mine]) this.release(id);
  }

  getRun(runId: number): StoredRun | null {
    const row = this.#db.orm.select().from(run).where(eq(run.id, runId)).get();
    if (row === undefined) return null;
    const steps = this.#db.orm
      .select()
      .from(runStep)
      .where(eq(runStep.runId, runId))
      .orderBy(asc(runStep.index))
      .all()
      .map(toRunStep);
    return { record: toRunRecord(row), steps, endReason: endReasonOf(row) };
  }

  /** A page of runs newest first (by start, then id), by type and status. */
  listRuns(query: RunQuery = {}): RunPage {
    const limit = pageLimit(query);
    const where: SQL[] = [];
    if (query.type !== undefined) where.push(eq(run.type, query.type));
    if (query.status !== undefined) where.push(eq(run.status, query.status));
    const before = query.before;
    if (before !== undefined) {
      const older = or(
        lt(run.startedAt, before.startedAt),
        and(eq(run.startedAt, before.startedAt), lt(run.id, before.id)),
      );
      if (older !== undefined) where.push(older);
    }
    const rows = this.#db.orm
      .select()
      .from(run)
      .where(and(...where))
      .orderBy(desc(run.startedAt), desc(run.id))
      .limit(limit + 1)
      .all();
    const runs: ListedRun[] = rows
      .slice(0, limit)
      .map((r) => ({ record: toRunRecord(r), endReason: endReasonOf(r) }));
    const last = runs.at(-1);
    const next =
      rows.length > limit && last !== undefined
        ? { startedAt: last.record.startedAt, id: last.record.id }
        : null;
    return { runs, next };
  }

  #runningRow(runId: number): RunRow {
    const row = this.#db.orm.select().from(run).where(eq(run.id, runId)).get();
    if (row === undefined) throw new Error(`SqliteRunStore: no run ${runId}`);
    if (row.status !== 'running') {
      throw new Error(`SqliteRunStore: run ${runId} is ${row.status}, not running`);
    }
    return row;
  }

  #beat(row: RunRow): Record<string, unknown> {
    return { ...(row.detail ?? {}), instance: this.#process.id, heartbeatAt: iso(this.#now()) };
  }

  #open(runId: number): void {
    this.#mine.add(runId);
    this.#process.openOn(this.#db).add(runId);
    this.#arm();
  }

  #arm(): void {
    if (this.#timer !== null || this.#mine.size === 0) return;
    this.#timer = this.#timers.setTimeout(() => {
      this.#timer = null;
      try {
        this.heartbeat();
      } catch (error) {
        this.#onError(error);
      }
      this.#arm();
    }, this.#heartbeatMs);
  }
}

export function createSqliteRunStore(options: SqliteRunStoreOptions): SqliteRunStore {
  return new SqliteRunStore(options);
}
