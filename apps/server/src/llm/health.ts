// The scheduled model health check (S§5.7 "Reliability": "a scheduled deterministic probe that
// raises a normal system notification when the model is down"; P§2 exit criterion "Model outage
// drill": the notification fires once). Deterministic, and never a model call: for each enabled
// endpoint, down means its breaker is open, its stored key cannot be decrypted, or the cheapest
// keyed request on its wire, one that costs no tokens (the model record on the Messages wire,
// `/models` on Chat Completions), is answered 401, or cannot connect or times out on two runs in a
// row on the same connection (its creation, wire, base URL, model and key; counted in memory, so a
// restart or a change of any of them starts the count again; one such run is not evidence either
// way). Any other answer (a gateway's 403 on a side door, a 404, a 5xx) is not taken as down: the
// breaker hears real calls. It is not taken as back either: a run that finds nothing against an
// endpoint leaves the state notified last as it is, unless there is evidence of a recovery
// (`recovered`). What an outage has shown is kept in memory, so after a restart a "back" can wait
// for the next model call that works.
//
// One system notification when an endpoint goes from up to down, none while it stays down, and
// one "back" notice when it recovers. The once-only state is the outbox's own audit trail: each
// notice's stable key names the endpoint (id and creation instant, so a reused id is another
// endpoint), a sequence number and the state, and the latest such key is the state notified last.
// It survives a restart and needs no column. The text names the endpoint (at most 100 characters
// of its name, on one line) and its role, never its URL or its key.
import { type Database, DEFAULT_PROFILE_ID, schema } from '@agentic-dasher/db';
import {
  ChatCompletionsAdapter,
  type EndpointKey,
  MessagesAdapter,
  madeNoConnection,
  type ProbeFetch,
} from '@agentic-dasher/llm';
import { and, asc, desc, eq, isNull, like } from 'drizzle-orm';
import { recordEvent } from '../notify/record.ts';
import type { JobDefinition } from '../scheduler/index.ts';
import type { SecretBox } from '../secrets/index.ts';
import { BREAKER_FAILURES, noConnectionFailures } from './breaker.ts';
import {
  capabilitiesOf,
  connectionKey,
  type Row,
  readKey,
  rowById,
  sameConnection,
  T,
} from './store.ts';

export const LLM_HEALTH_JOB_NAME = 'llm-health';
/**
 * Each endpoint's request. They are all sent at once, so a run in which every one hangs takes this
 * long after the DNS gate, whose own wait (at most about 98 s) counts against the run's deadline.
 */
export const LLM_HEALTH_REQUEST_MS = 10_000;
const MAX_MODELS_BYTES = 4 * 1024 * 1024;

type Down = 'breaker_open' | 'key_unreadable' | 'unreachable' | 'key_refused';
const WORDS: Record<Down, string> = {
  breaker_open: 'its last calls failed',
  key_unreadable: 'its stored key cannot be decrypted, so enter it again',
  unreachable: 'it cannot be reached',
  key_refused: 'it refused the stored key',
};

/**
 * What the free request showed. `shut`: a 4xx that is no 401, 408 or 429: the server is reached and
 * does not serve this request, which says nothing of model calls. `other`: any other failure.
 */
type Answer = 'ok' | 'shut' | 'refused' | 'unreachable' | 'other';

/** What the runs of one outage have shown of a connection. */
interface Outage {
  /** Model calls had failed, as many in a row as open the breaker. */
  readonly callsFailed: boolean;
  /** Runs in a row, up to this one, that found nothing against it and whose free request succeeded. */
  readonly successes: number;
}
const NOTHING_SHOWN: Outage = { callsFailed: false, successes: 0 };

/**
 * Whether an endpoint notified as down, with nothing found against it in this run, is back. What
 * ends an outage answers what was seen of it:
 * - calls had failed, and one has worked since (and none has failed after it); or
 * - too few calls have failed in a row to open the breaker, and the free request succeeded or met a
 *   shut door; or
 * - every failed call since the last that worked made no connection, and the server is reached
 *   again: the free request has succeeded on two runs in a row. For calls the server answered, or
 *   let time out, that success is no news: a removed model still has a model list.
 */
function recovered(
  outage: Outage,
  failures: number,
  noConnection: boolean,
  answer: Answer | null,
): boolean {
  if (outage.callsFailed && failures === 0) return true;
  if (failures < BREAKER_FAILURES) return answer === 'ok' || answer === 'shut';
  return noConnection && outage.successes >= 2;
}

export interface LlmHealthJobOptions {
  readonly db: Database;
  readonly secrets: SecretBox;
  readonly now: () => number;
  /** The endpoints' transport; the global fetch by default. */
  readonly fetch?: ProbeFetch;
  readonly log?: (line: string) => void;
  /** croner syntax, UTC. Every 15 minutes by default. */
  readonly cron?: string;
  readonly requestMs?: number;
  /** The miss counts per connection; a fresh map by default (tests pass one to look in). */
  readonly misses?: Map<string, number>;
}

export function llmHealthJob(options: LlmHealthJobOptions): JobDefinition {
  const { db, secrets, now } = options;
  const f = options.fetch === undefined ? {} : { fetch: options.fetch };
  const ms = options.requestMs ?? LLM_HEALTH_REQUEST_MS;
  /** Per connection (store.ts connectionKey): runs in a row whose free request could not reach it. */
  const misses = options.misses ?? new Map<string, number>();

  /** What the runs of the outage an endpoint is in have shown, per connection. */
  const outages = new Map<string, Outage>();
  const noConnections = noConnectionFailures(db);

  /** The cheapest keyed request on the endpoint's wire. */
  async function ask(row: Row, key: EndpointKey | null, signal: AbortSignal): Promise<Answer> {
    const endpoint = {
      baseUrl: row.baseUrl,
      model: row.modelId,
      key,
      capabilities: capabilitiesOf(row),
    };
    const limits = { signal, deadlineAt: Date.now() + ms };
    const r =
      row.wire === 'anthropic_messages'
        ? await new MessagesAdapter(f).getModel(endpoint, limits)
        : await new ChatCompletionsAdapter(f).fetchJson(endpoint, {
            path: '/models',
            from: 'base',
            maxBytes: MAX_MODELS_BYTES,
            ...limits,
          });
    if (r.ok) return 'ok';
    const { kind, status } = r.failure;
    if (kind === 'auth' && status === 401) return 'refused';
    if (madeNoConnection(kind, status) || kind === 'timeout') return 'unreachable';
    if (status === null || status < 400 || status >= 500) return 'other';
    return status === 408 || status === 429 ? 'other' : 'shut';
  }

  const E = schema.notificationEvent;
  /** The state last notified for an endpoint, and how many notices it has had. */
  function notified(row: Row): { prefix: string; down: boolean; count: number } {
    const prefix = `llm-endpoint:${row.id}:${row.createdAt}:`;
    const keys = db.orm
      .select({ key: E.key })
      .from(E)
      .where(and(eq(E.profileId, DEFAULT_PROFILE_ID), like(E.key, `${prefix}%`)))
      .orderBy(desc(E.id))
      .all();
    return { prefix, down: keys[0]?.key.endsWith(':down') ?? false, count: keys.length };
  }

  return {
    name: LLM_HEALTH_JOB_NAME,
    cron: options.cron ?? '*/15 * * * *',
    deadlineMs: 2 * 60_000,
    networkGate: true,
    handler: async (context) => {
      const rows = db.orm.select().from(T).where(isNull(T.disabledAt)).orderBy(asc(T.id)).all();
      // A connection no longer read (moved, switched off, deleted) loses what is held of it.
      const read = new Set(rows.map(connectionKey));
      for (const m of [misses, outages]) for (const k of m.keys()) if (!read.has(k)) m.delete(k);
      const down: number[] = [];
      let notices = 0;
      // The breakers as the run begins, and every request at once: one that hangs holds up the run by
      // its own limit, not by one limit for each endpoint. Then judged and recorded in a fixed order.
      const asked = await Promise.all(
        rows.map(async (row) => {
          const id = connectionKey(row);
          const open = row.breakerOpenUntil !== null && Date.parse(row.breakerOpenUntil) > now();
          const failures = row.consecutiveFailures ?? 0;
          const noConnection = (noConnections.get(id) ?? 0) >= failures;
          const key = readKey(secrets, row);
          const answer = open || key === 'unreadable' ? null : await ask(row, key, context.signal);
          return { row, id, open, failures, noConnection, key, answer };
        }),
      );
      for (const { row, id, open, failures, noConnection, key, answer } of asked) {
        if (context.signal.aborted) break;
        // Switched off, deleted or pointed elsewhere while it was asked: the answer is not about it.
        const current = rowById(db, row.id);
        if (current === undefined || current.disabledAt !== null) continue;
        if (!sameConnection(current, row)) continue;
        let reason: Down | null = null;
        if (open) reason = 'breaker_open';
        else if (key === 'unreadable') reason = 'key_unreadable';
        else if (answer === 'refused') reason = 'key_refused';
        else if (answer === 'unreachable') reason = 'unreachable';

        const missed = reason === 'unreachable' ? (misses.get(id) ?? 0) + 1 : 0;
        misses.set(id, missed);
        const had = outages.get(id) ?? NOTHING_SHOWN;
        const outage: Outage = {
          callsFailed: had.callsFailed || failures >= BREAKER_FAILURES,
          successes: reason === null && answer === 'ok' ? had.successes + 1 : 0,
        };
        outages.set(id, outage);
        // One run that could not reach it is not evidence yet, of an outage or of a recovery.
        if (missed === 1) continue;
        const last = notified(row);
        // Nothing found against an endpoint notified as down is not yet a recovery.
        const isDown =
          reason !== null || (last.down && !recovered(outage, failures, noConnection, answer));
        if (isDown) down.push(row.id);
        if (isDown === last.down) continue;
        // A call that worked before the outage was found is no sign of its end.
        if (isDown) outages.set(id, { ...outage, callsFailed: failures >= BREAKER_FAILURES });
        const name = [...(row.name ?? `endpoint ${row.id}`).replace(/[\p{Cc}\u2028\u2029]+/gu, ' ')]
          .slice(0, 100)
          .join('');
        const said = `The ${row.role} model "${name}"`;
        const text =
          reason === null
            ? `${said} is back.`
            : `${said} is down: ${WORDS[reason]}. Model-assisted steps use rules only until it is back.`;
        const noticeKey = `${last.prefix}${last.count + 1}:${reason === null ? 'up' : 'down'}`;
        recordEvent(db, {
          profileId: DEFAULT_PROFILE_ID,
          event: { kind: 'system', key: noticeKey, text },
          now,
        });
        notices += 1;
        options.log?.(`llm: health_${reason === null ? 'up' : 'down'} endpoint=${row.id}`);
      }
      return { checked: rows.length, down, notices };
    },
  };
}
