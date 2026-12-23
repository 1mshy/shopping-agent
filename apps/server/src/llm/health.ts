// The scheduled model health check (S§5.7 "Reliability": "a scheduled probe that raises a normal
// system notification when the model is down"; P§2 exit criterion "Model outage drill": the
// notification fires once).
//
// Finding an endpoint down is deterministic and costs nothing. Down means its breaker is open, its
// stored key cannot be decrypted, or the cheapest keyed request on its wire, one that costs no
// tokens (the model record on the Messages wire, `/models` on Chat Completions), is answered 401, or
// cannot connect or times out on two runs in a row on the same connection (its creation, wire, base
// URL, model and key; counted in memory, so a restart or a change of any of them starts the count
// again; one such run is not evidence either way). Any other answer (a gateway's 403 on a side door,
// a 404, a 5xx) is not taken as down: the breaker hears real calls.
//
// Nor is it taken as back: a model that is gone still has a model list. An endpoint notified as down
// is back once a model call to it has worked, and nothing else says so:
// - a person's: a run saw as many failed calls in a row as open the breaker, one has worked since,
//   and after it neither has a call failed nor a run found anything against the endpoint; or
// - the job's own probe (health-probe.ts), sent when nothing is found against the endpoint and its
//   free request was not answered 429. This is the job's only model call: an endpoint that is not
//   notified as down is never sent one.
//
// A run that is cut (its deadline, a shutdown) records the endpoints it had an answer about, as it is
// cut, and nothing of the others.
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
  type ProbeFetch,
} from '@agentic-dasher/llm';
import { and, asc, desc, eq, isNull, like } from 'drizzle-orm';
import { recordEvent } from '../notify/record.ts';
import { createSqliteRunStore, type SqliteRunStore } from '../runs/index.ts';
import type { JobDefinition } from '../scheduler/index.ts';
import type { SecretBox } from '../secrets/index.ts';
import { BREAKER_FAILURES, persistedBreaker } from './breaker.ts';
import { healthProbe } from './health-probe.ts';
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
 * Each endpoint's free request. The endpoints are handled all at once, each one's probe right after
 * its own free request, so however many hang a run takes at most the DNS gate's wait (about 98 s,
 * which counts against the run's deadline), this, a probe's 30 s and the harness's 1 s of grace.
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

/** What the free request showed. `limited`: a 429, so no probe is sent. `answered`: anything else. */
type Answer = 'refused' | 'unreachable' | 'limited' | 'answered';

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
  readonly probeMs?: number;
  /** Where the probes are recorded; a store of its own by default. */
  readonly runs?: SqliteRunStore;
  /** The miss counts per connection; a fresh map by default (tests pass one to look in). */
  readonly misses?: Map<string, number>;
}

export function llmHealthJob(options: LlmHealthJobOptions): JobDefinition {
  const { db, secrets, now } = options;
  const f = options.fetch === undefined ? {} : { fetch: options.fetch };
  const ms = options.requestMs ?? LLM_HEALTH_REQUEST_MS;
  /** Per connection (store.ts connectionKey): runs in a row whose free request could not reach it. */
  const misses = options.misses ?? new Map<string, number>();

  /**
   * The connections that a run saw with as many failed calls in a row as open the breaker, until a
   * run with fewer finds something against them, or they are up. In memory: after a restart the probe
   * answers.
   */
  const sawFailed = new Set<string>();
  const log = options.log ?? (() => {});
  const probe = healthProbe({
    db,
    now,
    runs: options.runs ?? createSqliteRunStore({ db, now }),
    fetch: options.fetch,
    log,
    probeMs: options.probeMs,
  });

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
    if (r.ok) return 'answered';
    const { kind, status } = r.failure;
    if (kind === 'auth' && status === 401) return 'refused';
    // A connection that broke after a status had reached the server; a timeout has shown nothing, a
    // status before it or not.
    if ((kind === 'network' && status === null) || kind === 'timeout') return 'unreachable';
    return status === 429 ? 'limited' : 'answered';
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

  /** What a run finds out about one endpoint: its breaker first, then its server, then its model. */
  async function look(row: Row, signal: AbortSignal) {
    const id = connectionKey(row);
    const trial = { startedAt: null };
    const open = persistedBreaker({
      db,
      endpointId: row.id,
      connection: row,
      trial,
      now,
      log,
    }).windowOpen();
    const failures = row.consecutiveFailures ?? 0;
    if (failures >= BREAKER_FAILURES) sawFailed.add(id);
    const last = notified(row);
    const key = readKey(secrets, row);
    const answer = open || key === 'unreadable' ? null : await ask(row, key, signal);
    let worked = failures === 0 && sawFailed.has(id);
    if (last.down && !worked && key !== 'unreadable' && answer === 'answered') {
      worked = await probe(row, key, signal);
    }
    return { id, open, failures, last, key, answer, worked };
  }

  return {
    name: LLM_HEALTH_JOB_NAME,
    cron: options.cron ?? '*/15 * * * *',
    deadlineMs: 3 * 60_000,
    networkGate: true,
    handler: async ({ signal }) => {
      const rows = db.orm.select().from(T).where(isNull(T.disabledAt)).orderBy(asc(T.id)).all();
      // A connection no longer read (moved, switched off, deleted) loses what is held of it.
      const read = new Set(rows.map(connectionKey));
      for (const held of [misses, sawFailed]) {
        for (const id of held.keys()) if (!read.has(id)) held.delete(id);
      }
      const down: number[] = [];
      let notices = 0;
      // The breakers as the run begins, and every endpoint at once: one that hangs holds up the run by
      // its own limits, not by one limit for each. Then judged and recorded in a fixed order.
      const found = new Map<Row, Awaited<ReturnType<typeof look>>>();
      const looking = Promise.all(
        rows.map(async (row) => {
          const seen = await look(row, signal);
          // What ends after the cut was ended by it, and shows nothing.
          if (!signal.aborted) found.set(row, seen);
        }),
      );
      let atCut = () => {};
      const cut = new Promise<void>((resolve) => {
        atCut = resolve;
      });
      signal.addEventListener('abort', atCut, { once: true });
      // At once when it is cut: the job's next run may begin before the last request has let go.
      await Promise.race([looking, cut]);
      signal.removeEventListener('abort', atCut);
      for (const row of rows) {
        const seen = found.get(row);
        if (seen === undefined) continue;
        const { id, open, failures, last, key, answer, worked } = seen;
        // Switched off, deleted or pointed elsewhere while it was asked: the answer is not about it.
        const current = rowById(db, row.id);
        if (current === undefined || current.disabledAt !== null) continue;
        if (!sameConnection(current, row)) continue;
        let reason: Down | null = null;
        if (open) reason = 'breaker_open';
        else if (key === 'unreadable') reason = 'key_unreadable';
        else if (answer === 'refused') reason = 'key_refused';
        else if (answer === 'unreachable') reason = 'unreachable';

        // What earlier runs saw is no sign once this one has found something, or once it is up: a call
        // that worked before either says nothing of what comes after.
        if (failures < BREAKER_FAILURES && (reason !== null || !last.down)) sawFailed.delete(id);
        const missed = reason === 'unreachable' ? (misses.get(id) ?? 0) + 1 : 0;
        misses.set(id, missed);
        // One run that could not reach it is not evidence yet, of an outage or of a recovery.
        if (missed === 1) continue;
        // Nothing found against an endpoint notified as down is not yet a recovery.
        const isDown = reason !== null || (last.down && !worked);
        if (isDown) down.push(row.id);
        if (isDown === last.down) continue;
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
        log(`llm: health_${reason === null ? 'up' : 'down'} endpoint=${row.id}`);
      }
      // One still out ends with the signal, and the record of its probe with it.
      await looking;
      return { checked: found.size, down, notices };
    },
  };
}
