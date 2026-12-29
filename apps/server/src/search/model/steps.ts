// The fast search's model steps (S§5.6 steps 1, 5 and 7; S§5.7; P2-6c): interpret, the batched
// judge and the summary, each through the harness (`Run.call`: budgets, breaker, retries, events)
// and the structured-output ladder, recorded as one run (`recordRun`) of type `fast_search`.
//
// One harness run per search, started at the first model call and linked from `search_run.run_id`,
// ended by the service's `end` hook before the search's own end is written. Its budgets, all
// enforced by the harness before every call: the search's own deadline; 20 s a call (retries
// included); 6 turns (three steps, each with its one repair); 30,000 input tokens; USD 0.03 as
// nano-units (where the endpoint's prices are in another currency or unknown, the harness enforces
// no spend cap and records the cost as unknown). A search that makes no model call has no run. The
// judge's batch is cut to what the tokens and the money left can pay for before it is sent.
//
// Roles: interpret and the summary on the `planner` role's endpoint, the judge on the `judge`
// role's; a role with no endpoint leaves its steps out, as if not injected. Each step that fails
// for any reason (no reply, invalid after its repair, a refusal, a truncation, an open breaker, a
// budget, a cancel, a throw) resolves to null for the pipeline ("absent"), with one log record of
// codes and ids only: never model text, page text, a URL or a key.
import {
  type CallResult,
  type CallSpec,
  type Clock,
  inputTokenBound,
  type Prompt,
  type RecorderFailure,
  type Run,
  type RunEndpoint,
  type RunEvent,
  type RunRecorder,
  type RunStore,
  recordRun,
  renderPrompt,
  SEARCH_INTERPRET_PROMPT,
  SEARCH_JUDGE_PROMPT,
  SEARCH_SUMMARY_PROMPT,
  startRun,
} from '@agentic-dasher/agent';
import { type Database, schema } from '@agentic-dasher/db';
import {
  askStructured,
  askStructuredBatch,
  type StructuredCall,
  type StructuredCallRequest,
  type StructuredMiss,
  type WireReply,
} from '@agentic-dasher/llm';
import { PlannerOutput, type ReasoningEffort } from '@agentic-dasher/shared';
import { eq } from 'drizzle-orm';
import { briefly } from '../../runs/tx.ts';
import type { Timers } from '../../scheduler/time.ts';
import { keepFirst } from '../judged.ts';
import { errorName } from '../log.ts';
import {
  type ModelSearch,
  type ModelStepsFor,
  NOT_BUILT,
  type SearchLogRecord,
  type SearchModelSteps,
} from '../types.ts';
import {
  JUDGE_ITEM,
  judgeValues,
  type Prepared,
  prepare,
  recalled,
  takeVerdicts,
  type Verdict,
  type Versions,
  verdictsOf,
} from './judge.ts';
import { SUMMARY_REPLY, summaryFacts, toSegments } from './summary.ts';

/** S§5.7 run-type table: a fast-search step has 20 s a call. */
export const FAST_SEARCH_PER_CALL_MS = 20_000;
/** Each of the three steps and its one repair. */
export const FAST_SEARCH_MAX_TURNS = 6;
/** S§5.6 "Targets": at most 30K tokens on a mini-class model. */
export const FAST_SEARCH_MAX_INPUT_TOKENS = 30_000;
/** S§5.6 "Targets": a hard cap of $0.03, as nano-units. */
export const FAST_SEARCH_MAX_SPEND = { amountNanos: 30_000_000, currency: 'USD' } as const;

/**
 * Output caps (thinking counts as output on the Messages wire): interpret and the summary are
 * short answers at low effort; the judge's measured largest output at medium effort was 1,891
 * tokens for 15 listings (spike D), so it keeps spike D's cap of 4,096.
 */
export const STEP_LIMITS = {
  interpret: { effort: 'low', maxOutputTokens: 2_048 },
  judge: { effort: 'medium', maxOutputTokens: 4_096 },
  summary: { effort: 'low', maxOutputTokens: 1_024 },
} as const satisfies Record<string, { effort: ReasoningEffort; maxOutputTokens: number }>;

/**
 * What the ladder adds to a judge request beyond the prompt (the schema, the instruction), as an
 * allowance in the input bound the batch is sized by.
 */
const LADDER_ALLOWANCE_TOKENS = 3_000;

/** What serves a role (the endpoint service's `forRole`); null when the role has none. */
export interface ModelEndpoint extends RunEndpoint {
  /** The stored prices are incomplete: `prices` is null and the cost is unknown. */
  readonly pricesIncomplete: boolean;
}
export type EndpointFor = (role: 'planner' | 'judge') => ModelEndpoint | null;

export interface SearchModelsDeps {
  readonly db: Database;
  readonly store: RunStore;
  readonly endpointFor: EndpointFor;
  readonly now: () => number;
  /** Beside `now`, what is never set back (the harness's `Clock.monotonic`). */
  readonly monotonic?: () => number;
  /** The harness's clock; one on `now`, `monotonic` and `timers` by default. */
  readonly clock?: Clock;
  readonly timers?: Timers;
  readonly log: (record: SearchLogRecord) => void;
  /**
   * The summary step (fix round 1, the orchestrator's ruling): off unless this is true. Free model
   * wording cannot be checked by code for a false claim (a store named in text, "cheapest on the
   * internet", a figure written in words), so the composition root does not turn it on.
   */
  readonly summary?: boolean;
  /** Hears every harness event of every search's run (the smoke script, tests). */
  readonly onEvent?: (searchRunId: number, event: RunEvent) => void;
  /** Hears each judged listing and where its verdict came from (the smoke script, tests). */
  readonly onVerdict?: (
    searchRunId: number,
    verdict: Verdict & { readonly source: 'model' | 'cache' | 'person' },
  ) => void;
}

/** A Clock on the search's own `now` and timers, so fake time drives both. */
export function clockOf(now: () => number, timers: Timers, monotonic?: () => number): Clock {
  return {
    now,
    ...(monotonic === undefined ? {} : { monotonic }),
    sleep: (ms, signal) =>
      new Promise((resolve) => {
        if (signal.aborted || ms <= 0) return resolve();
        const done = () => {
          timers.clearTimeout(handle);
          signal.removeEventListener('abort', done);
          resolve();
        };
        const handle = timers.setTimeout(done, ms);
        signal.addEventListener('abort', done, { once: true });
      }),
  };
}

type Reason = string;

/** A code for a ladder miss, for the log: its kind and, where it has one, a fixed code. */
function missCode(miss: StructuredMiss<Reason>): string {
  switch (miss.kind) {
    case 'no_reply':
      return `no_reply:${miss.reason}`;
    case 'invalid':
      return `invalid:${miss.problem}`;
    case 'truncated':
      return `truncated:${miss.limit}`;
    default:
      return miss.kind;
  }
}

function reasonOf(result: Exclude<CallResult, { kind: 'reply' }>): Reason {
  if (result.kind === 'budget') return `budget_${result.budget}`;
  if (result.kind === 'failed') return `failed_${result.failure.kind}`;
  return result.kind;
}

/**
 * A text's decimal digits as ASCII, by value: NFKC first (fullwidth `２` becomes `2`), then every
 * other decimal digit (`\p{Nd}`, which NFKC leaves as it is in scripts such as Arabic-Indic `٢`) is
 * mapped to its value: its distance from the first digit of its block of consecutive digits, mod 10.
 */
export function asciiDigits(text: string): string {
  return text.normalize('NFKC').replace(/\p{Nd}/gu, (d) => {
    let cp = d.codePointAt(0) as number;
    const at = cp;
    while (/\p{Nd}/u.test(String.fromCodePoint(cp - 1))) cp -= 1;
    return String((at - cp) % 10);
  });
}

/** Every run of decimal digits in a text, by value. */
const digitRuns = (text: string): string[] => asciiDigits(text).match(/[0-9]+/g) ?? [];

/**
 * The planner's answer with no figure the person did not type (fix rounds 1 and 2, the
 * orchestrator's rulings): the pack quantity is never the model's (always null); a must-have whose
 * value holds digits is kept only when every run of digits in it (any script, by value, after NFKC)
 * is a run of digits in the typed text, else it is dropped. The name, the queries, the brand, the
 * model and must-haves without digits are search wording and stay as written.
 */
export function typedFigures(plan: PlannerOutput, typed: string): PlannerOutput {
  const runs = new Set(digitRuns(typed));
  return {
    ...plan,
    intent: {
      ...plan.intent,
      packQuantity: null,
      mustHave: plan.intent.mustHave.filter((m) => digitRuns(m.value).every((d) => runs.has(d))),
    },
  };
}

/** What a verdict of this endpoint is made under. */
const versionsOf = ({ endpoint }: ModelEndpoint): Versions => ({
  promptVersion: SEARCH_JUDGE_PROMPT.version,
  modelId: endpoint.model,
});

export function createSearchModels(deps: SearchModelsDeps): ModelStepsFor {
  const clock =
    deps.clock ?? (deps.timers ? clockOf(deps.now, deps.timers, deps.monotonic) : undefined);
  return (search: ModelSearch): SearchModelSteps => {
    const { searchRunId } = search;
    const log = (event: string, fields: Record<string, unknown> = {}) =>
      deps.log({ level: 'warn', event, searchRunId, ...fields });
    /** Steps that are due and cannot be built (P2-F7): asked, each is absent, so the record says so. */
    const notBuilt: { [K in 'interpret' | 'judge' | 'summarise']?: typeof NOT_BUILT } = {};
    const lose = (role: 'planner' | 'judge') => {
      if (role === 'judge') notBuilt.judge = NOT_BUILT;
      else {
        notBuilt.interpret = NOT_BUILT;
        if (deps.summary === true) notBuilt.summarise = NOT_BUILT;
      }
    };
    const ask = (role: 'planner' | 'judge'): ModelEndpoint | null => {
      try {
        return deps.endpointFor(role);
      } catch (error) {
        log('model_endpoint_unavailable', { role, error: errorName(error) });
        lose(role);
        return null;
      }
    };
    const planner = ask('planner');
    const judgeEndpoint = ask('judge');
    if (planner === null && judgeEndpoint === null) return notBuilt;

    let recorder: RunRecorder;
    try {
      recorder = recordRun({
        store: deps.store,
        profileId: search.profileId,
        secrets: [planner?.endpoint.key ?? null, judgeEndpoint?.endpoint.key ?? null],
        onStoreError: (failure: RecorderFailure) =>
          log('model_run_store_error', {
            operation: failure.operation,
            error: errorName(failure.error),
          }),
      });
    } catch (error) {
      log('model_run_refused', { error: errorName(error) });
      if (planner !== null) lose('planner');
      if (judgeEndpoint !== null) lose('judge');
      return notBuilt;
    }

    let run: Run | null = null;
    let linked = false;
    let ended = false;
    const inFlight = new Set<Promise<unknown>>();

    /** Writes `search_run.run_id` once the run's row exists. Best effort, logged. */
    const link = () => {
      const runId = recorder.runId;
      if (linked || runId === null) return;
      try {
        briefly(deps.db, () => {
          deps.db.orm
            .update(schema.searchRun)
            .set({ runId })
            .where(eq(schema.searchRun.id, searchRunId))
            .run();
        });
        linked = true;
      } catch (error) {
        log('model_run_not_linked', { runId, error: errorName(error) });
      }
    };

    /** The search's run, started at its first model call; null once ended or cancelled. */
    const runOf = (): Run | null => {
      if (ended || search.cancelled.aborted) return null;
      if (run !== null) return run;
      const deadlineMs = Math.floor(search.deadline - (search.now ?? deps.now)());
      if (deadlineMs <= 0) return null;
      run = startRun({
        type: 'fast_search',
        budget: {
          maxTurns: FAST_SEARCH_MAX_TURNS,
          deadlineMs,
          maxInputTokens: FAST_SEARCH_MAX_INPUT_TOKENS,
          maxSpend: { ...FAST_SEARCH_MAX_SPEND },
        },
        signal: search.cancelled,
        perCallMs: FAST_SEARCH_PER_CALL_MS,
        ...(clock ? { clock } : {}),
        onEvent: (event) => {
          recorder.onEvent(event);
          try {
            deps.onEvent?.(searchRunId, event);
          } catch {
            // A listener never reaches the run.
          }
        },
      });
      link();
      return run;
    };

    type Limits = { readonly effort: ReasoningEffort; readonly maxOutputTokens: number };
    /** The ladder's request as a call of the run: the step's prompt version, effort and cap. */
    const callOf = (
      endpoint: ModelEndpoint,
      prompt: Prompt,
      limits: Limits,
      request: StructuredCallRequest,
    ): CallSpec => ({
      endpoint,
      promptVersion: prompt.version,
      system: request.system,
      messages: request.messages,
      tools: request.tools,
      toolChoice: request.toolChoice,
      output: request.output,
      effort: limits.effort,
      maxOutputTokens: limits.maxOutputTokens,
    });

    /** The ladder's call, through the run. */
    const callFor =
      (r: Run, endpoint: ModelEndpoint, prompt: Prompt, limits: Limits): StructuredCall<Reason> =>
      async (request) => {
        const result = await r.call(callOf(endpoint, prompt, limits, request));
        return result.kind === 'reply'
          ? { ok: true, reply: result.reply }
          : { ok: false, reason: reasonOf(result) };
      };

    /** Runs one step: null when it cannot run, fails or throws (logged once, codes only). */
    const step = async <T>(
      name: string,
      work: (r: Run) => Promise<T | null>,
    ): Promise<T | null> => {
      const r = runOf();
      if (r === null) return null;
      const p = (async () => {
        try {
          return await work(r);
        } catch (error) {
          log('model_step_failed', { step: name, error: errorName(error) });
          return null;
        }
      })();
      inFlight.add(p);
      try {
        return await p;
      } finally {
        inFlight.delete(p);
      }
    };

    const notify = (v: Verdict, source: 'model' | 'cache' | 'person') => {
      try {
        deps.onVerdict?.(searchRunId, { ...v, source });
      } catch {
        // A listener never reaches the step.
      }
    };

    const steps: SearchModelSteps = {
      ...notBuilt,
      ...(planner === null
        ? {}
        : {
            interpret: (request) =>
              step('interpret', async (r) => {
                const rendered = renderPrompt(SEARCH_INTERPRET_PROMPT, {
                  text: request.text,
                  country: request.market.country,
                  language: request.market.language,
                });
                const answer = await askStructured({
                  name: 'search_intent',
                  wire: planner.adapter.wire,
                  capabilities: planner.endpoint.capabilities,
                  system: rendered.system,
                  messages: rendered.messages,
                  schema: PlannerOutput,
                  call: callFor(r, planner, SEARCH_INTERPRET_PROMPT, STEP_LIMITS.interpret),
                });
                if (answer.ok) return typedFigures(answer.value, request.text);
                log('model_step_absent', { step: 'interpret', code: missCode(answer.miss) });
                return null;
              }),
          }),
      ...(planner === null || deps.summary !== true
        ? {}
        : {
            summarise: (request) =>
              step('summary', async (r) => {
                if (r.budgetHits.length > 0) {
                  log('model_step_absent', { step: 'summary', code: 'budget_spent' });
                  return null;
                }
                const rendered = renderPrompt(SEARCH_SUMMARY_PROMPT, {
                  facts: summaryFacts(request.result),
                });
                const answer = await askStructured({
                  name: 'search_summary',
                  wire: planner.adapter.wire,
                  capabilities: planner.endpoint.capabilities,
                  system: rendered.system,
                  messages: rendered.messages,
                  schema: SUMMARY_REPLY,
                  call: callFor(r, planner, SEARCH_SUMMARY_PROMPT, STEP_LIMITS.summary),
                });
                if (!answer.ok) {
                  log('model_step_absent', { step: 'summary', code: missCode(answer.miss) });
                  return null;
                }
                const segments = toSegments(answer.value.summary, request.result);
                if (segments === null)
                  log('model_step_absent', { step: 'summary', code: 'refused_by_code' });
                return segments;
              }),
          }),
      ...(judgeEndpoint === null
        ? {}
        : {
            // A read that fails costs its own listing's verdict; the failures are one log record.
            recall: ({ intent, listings }) => {
              const versions = versionsOf(judgeEndpoint);
              const errors: string[] = [];
              const held = listings.flatMap((listing) => {
                try {
                  return recalled(deps.db, intent, [listing], versions);
                } catch (error) {
                  errors.push(errorName(error));
                  return [];
                }
              });
              if (errors.length > 0) {
                log('verdicts_unread', { failed: errors.length, error: errors[0] ?? null });
              }
              return held.map(({ source, ...v }) => {
                notify(v, source);
                return v;
              });
            },
            judge: async (request) => {
              if (ended || search.cancelled.aborted) return null;
              let prepared: Prepared;
              try {
                prepared = prepare(deps.db, request.intent, request.listings);
              } catch (error) {
                log('model_step_failed', { step: 'judge', error: errorName(error) });
                return null;
              }
              if (prepared.send.length === 0) return null;
              return step('judge', async (r) => {
                const render = (rows: Prepared['send']) =>
                  renderPrompt(SEARCH_JUDGE_PROMPT, judgeValues(request.intent, rows));
                const ask = (rows: Prepared['send'], call: StructuredCall<Reason>) => {
                  const { system, messages } = render(rows);
                  return askStructuredBatch({
                    name: 'search_judge',
                    wire: judgeEndpoint.adapter.wire,
                    capabilities: judgeEndpoint.endpoint.capabilities,
                    system,
                    messages,
                    batch: { item: JUDGE_ITEM, idKey: 'id', ids: rows.map((s) => s.id) },
                    call,
                  });
                };
                // The batch, less the rows that are the last to keep a place (S§5.4, ../judged.ts)
                // until one call's input bound fits what is left of the input tokens…
                const kept = (rows: Prepared['send'], n: number) =>
                  keepFirst(rows, request.keep, n);
                let send = prepared.send;
                const left =
                  FAST_SEARCH_MAX_INPUT_TOKENS - r.totals('completed').inputTokensCharged;
                const bound = () =>
                  inputTokenBound(
                    { ...render(send), tools: [], toolChoice: { type: 'auto' }, output: null },
                    null,
                  ) + LADDER_ALLOWANCE_TOKENS;
                while (send.length > 0 && bound() > left) send = kept(send, send.length - 1);
                // …and until the harness's money gate would let the call through. The gate is asked
                // about the very request the ladder makes for these rows, which is not sent here.
                const affordable = async (rows: Prepared['send']): Promise<boolean> => {
                  let fits = true;
                  await ask(rows, async (asked) => {
                    fits = r.affords(
                      callOf(judgeEndpoint, SEARCH_JUDGE_PROMPT, STEP_LIMITS.judge, asked),
                    );
                    return { ok: false, reason: 'not_sent' };
                  });
                  return fits;
                };
                // Where not even one row can be paid for, the batch stays as it is: the harness
                // refuses it, and the run records the spend hit.
                for (let n = send.length; n > 0; n--) {
                  const fewer = kept(send, n);
                  if (await affordable(fewer)) {
                    send = fewer;
                    break;
                  }
                }
                if (send.length < prepared.send.length) {
                  log('judge_batch_cut', { asked: prepared.send.length, sent: send.length });
                }
                // Cut to nothing: nothing was sent.
                if (send.length === 0) return null;
                const call = callFor(r, judgeEndpoint, SEARCH_JUDGE_PROMPT, STEP_LIMITS.judge);
                // What a first reply settled is told before the repair is sent: the ladder reads that
                // reply once more, with no call behind it.
                const tellStanding = async (reply: WireReply) => {
                  let given = false;
                  const { items } = await ask(send, async () => {
                    if (given) return { ok: false, reason: 'not_sent' };
                    given = true;
                    return { ok: true, reply };
                  });
                  request.onStanding?.(verdictsOf(send, items));
                };
                let first: WireReply | null = null;
                const answer = await ask(send, async (asked) => {
                  if (first !== null) await tellStanding(first);
                  const result = await call(asked);
                  if (result.ok) first = result.reply;
                  return result;
                });
                const at = new Date(Math.floor(deps.now())).toISOString();
                const judged = takeVerdicts(
                  deps.db,
                  { ...prepared, send },
                  answer.items,
                  versionsOf(judgeEndpoint),
                  at,
                  (error) => log('verdict_not_cached', { error: errorName(error) }),
                );
                for (const v of judged) notify(v, 'model');
                if (answer.miss !== null) {
                  log(judged.length === 0 ? 'model_step_absent' : 'model_step_partial', {
                    step: 'judge',
                    code: missCode(answer.miss),
                    judged: judged.length,
                    missing: answer.missingIds.length,
                  });
                }
                return judged.length === 0 ? null : judged;
              });
            },
          }),
      end: async (status) => {
        await Promise.allSettled([...inFlight]);
        if (ended) return;
        ended = true;
        if (run === null) return;
        try {
          run.end(status === 'failed' ? 'failed' : 'completed');
        } catch (error) {
          log('model_run_end_failed', { error: errorName(error) });
        }
        link();
      },
    };
    return steps;
  };
}
