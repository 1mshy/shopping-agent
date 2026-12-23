// The health job's probe (S§5.7 "Reliability", P2-H4): one small model call that shows whether an
// endpoint notified as down serves model calls again. The job decides when one is due (health.ts);
// this sends it and answers whether it worked. It only ever ends a "down": nothing it returns can
// say one, and no sweep, alert or delivery reads it (S§2.4).
//
// - The call goes through the harness like any other (`Run`): the required budgets (S§2.6), a
//   versioned prompt, a run record of type `health_probe`. One attempt, no tool, no outside text.
// - Any reply is a success, one cut at its output cap too. What the reply says is never read.
// - The breaker hears of a probe that worked, as of any call that did. It does not hear of one that
//   failed: a job must not open an endpoint's breaker against a person, nor hold its trial call.
// - A probe whose reply comes after a person's calls have opened the breaker is older evidence than
//   they are: it neither closes the breaker nor counts as working.
// - At most LLM_HEALTH_PROBES_PER_DAY for an endpoint in any 24 hours, counted from the run rows,
//   which are written before the call is sent: a restart or a crash does not start the count again,
//   and a probe whose row cannot be written is not sent.
//
// The run's start and the count read the machine's clock, as the adapters read a call's deadline.
import {
  HEALTH_PROBE_PROMPT,
  type RunStore,
  recordRun,
  renderPrompt,
  startRun,
} from '@agentic-dasher/agent';
import { type Database, DEFAULT_PROFILE_ID, schema } from '@agentic-dasher/db';
import type { EndpointKey, ProbeFetch } from '@agentic-dasher/llm';
import { and, count, eq, gt, lt, sql } from 'drizzle-orm';
import type { SqliteRunStore } from '../runs/index.ts';
import { persistedBreaker } from './breaker.ts';
import {
  adapterFor,
  capabilitiesOf,
  iso,
  metaOf,
  pricesOf,
  type Row,
  rowById,
  sameConnection,
} from './store.ts';

/** How long a probe may take. A model slower than this is back only once a person's call works. */
export const LLM_HEALTH_PROBE_MS = 30_000;
/** The most probes of one endpoint in any 24 hours: one for each slot of the job's schedule. */
export const LLM_HEALTH_PROBES_PER_DAY = 96;
const MAX_OUTPUT_TOKENS = 16;
const DAY_MS = 86_400_000;
const { run: runs } = schema;

export interface HealthProbeOptions {
  readonly db: Database;
  readonly now: () => number;
  /** Where the probes are recorded, and counted from. */
  readonly runs: SqliteRunStore;
  readonly fetch?: ProbeFetch | undefined;
  readonly log: (line: string) => void;
  readonly probeMs?: number | undefined;
}

/** Whether a model call to the endpoint worked; false too when none was sent. Never rejects. */
export type HealthProbe = (
  row: Row,
  key: EndpointKey | null,
  signal: AbortSignal,
) => Promise<boolean>;

export function healthProbe(options: HealthProbeOptions): HealthProbe {
  const { db, now, log } = options;

  /** The probes of an endpoint in the last 24 hours. A row a day ahead (a clock set back) is not. */
  function sentToday(endpoint: string): number {
    const at = Date.now();
    const row = db.orm
      .select({ n: count() })
      .from(runs)
      .where(
        and(
          eq(runs.type, 'health_probe'),
          gt(runs.startedAt, iso(at - DAY_MS)),
          lt(runs.startedAt, iso(at + DAY_MS)),
          sql`json_extract(${runs.detail}, '$.endpoint') = ${endpoint}`,
        ),
      )
      .get();
    return row?.n ?? 0;
  }

  async function send(row: Row, key: EndpointKey | null, signal: AbortSignal): Promise<boolean> {
    // The free request came between: the endpoint may have been moved or switched off since, and a
    // person's calls may have opened its breaker.
    const current = rowById(db, row.id);
    if (signal.aborted || current === undefined || current.disabledAt !== null) return false;
    if (!sameConnection(current, row)) return false;
    const trial = { startedAt: null };
    const breaker = persistedBreaker({ db, endpointId: row.id, connection: row, trial, now, log });
    if (breaker.windowOpen()) return false;
    const endpoint = `${row.id}:${row.createdAt}`;
    if (sentToday(endpoint) >= LLM_HEALTH_PROBES_PER_DAY) {
      log(`llm: health_probe_limit endpoint=${row.id}`);
      return false;
    }
    const store: RunStore = {
      insertRun: (record) => options.runs.insertRun(record, { endpoint }),
      insertStep: (id, step, progress) => options.runs.insertStep(id, step, progress),
      endRun: (id, end) => options.runs.endRun(id, end),
      release: (id) => options.runs.release(id),
    };
    const recorder = recordRun({ store, profileId: DEFAULT_PROFILE_ID, secrets: [key] });
    const run = startRun({
      type: 'health_probe',
      budget: {
        maxTurns: 1,
        deadlineMs: options.probeMs ?? LLM_HEALTH_PROBE_MS,
        maxInputTokens: 4096,
        maxSpend: { amountNanos: 50_000_000, currency: 'USD' },
      },
      signal,
      retry: { maxAttempts: 1, baseDelayMs: 1, maxDelayMs: 1 },
      onEvent: recorder.onEvent,
    });
    let status: 'completed' | 'failed' = 'failed';
    /** Whether a window opened while the probe was out: the one it was sent after has passed. */
    let overtaken = false;
    try {
      if (recorder.runId === null) {
        log(`llm: health_probe_not_recorded endpoint=${row.id}`);
        return false;
      }
      const meta = metaOf(row);
      const result = await run.call({
        endpoint: {
          adapter: adapterFor(row.wire, options.fetch),
          endpoint: {
            baseUrl: row.baseUrl,
            model: row.modelId,
            key,
            capabilities: capabilitiesOf(row),
          },
          role: row.role,
          prices: meta === null || meta.prices.incomplete ? null : pricesOf(row),
          // Told of a success, never asked, told of no failure.
          breaker: {
            isOpen: () => false,
            recordSuccess: () => {
              overtaken = breaker.windowOpen();
              if (!overtaken) breaker.recordSuccess();
            },
            recordFailure: () => {},
          },
        },
        ...renderPrompt(HEALTH_PROBE_PROMPT),
        effort: 'off',
        maxOutputTokens: MAX_OUTPUT_TOKENS,
      });
      if (result.kind !== 'failed') status = 'completed';
      return result.kind === 'reply' && !overtaken;
    } finally {
      run.end(status);
    }
  }

  return async (row, key, signal) => {
    try {
      return await send(row, key, signal);
    } catch (error) {
      // One endpoint's probe must not cost the others their verdict. The name only: no message.
      const name = error instanceof Error ? error.name : 'unknown';
      log(`llm: health_probe_error endpoint=${row.id} error=${name}`);
      return false;
    }
  };
}
