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
// Nor is it taken as back: a model that is gone still has a model list. An endpoint that is down is back
// once a model call to it has worked, and nothing else says so:
// - a person's, or a capability probe's on a save: `worked_at` is set in its row (breaker.ts,
//   service.ts), and since then no call has failed and no run has found anything against it; or
// - the job's own probe (health-probe.ts), sent when nothing is found against the endpoint, no call has
//   worked and its free request was not answered 429. This is the job's only model call: an endpoint
//   that is not down is never sent one.
//
// A run that is cut (its deadline, a shutdown) records the endpoints it had an answer about, and
// nothing of the others. So does one that cannot look at an endpoint: it goes on without it.
//
// What the job holds each endpoint to be, and whether that was told, is in its row (health_json), written
// in the transaction that records the notice; health-notice.ts says when one is due and what it says.
// Only the count of runs that could not reach a connection is in memory: a second run right after a
// restart must not make an outage of one blip.
import { type Database, DEFAULT_PROFILE_ID, schema } from '@agentic-dasher/db';
import {
  ChatCompletionsAdapter,
  type EndpointKey,
  MessagesAdapter,
  type ProbeFetch,
} from '@agentic-dasher/llm';
import { and, asc, count, eq, gt, isNull, lt, notLike } from 'drizzle-orm';
import { recordEventInTransaction, replaceWaitingHealth } from '../notify/record.ts';
import { immediate } from '../notify/store.ts';
import { createSqliteRunStore, type SqliteRunStore } from '../runs/index.ts';
import type { JobDefinition } from '../scheduler/index.ts';
import type { SecretBox } from '../secrets/index.ts';
import { persistedBreaker } from './breaker.ts';
import {
  type DownReason,
  type HealthState,
  healthOf,
  LATER_CHANGE_MS,
  type Member,
  noticeDue,
  SLACK_MS,
} from './health-notice.ts';
import { healthProbe } from './health-probe.ts';
import {
  capabilitiesOf,
  connectionKey,
  iso,
  type Row,
  readKey,
  sameConnection,
  T,
} from './store.ts';

export const LLM_HEALTH_JOB_NAME = 'llm-health';
/** Then the notice's instant and the endpoints it is about: `:down=<ids>:up=<ids>`. */
const NOTICE_KEY = 'llm-outage:';
/**
 * Each endpoint's free request. The endpoints are handled all at once, each one's probe right after
 * its own free request, so however many hang a run takes at most the DNS gate's wait (about 98 s,
 * which counts against the run's deadline), this, a probe's 30 s and the harness's 1 s of grace.
 */
export const LLM_HEALTH_REQUEST_MS = 10_000;
const MAX_MODELS_BYTES = 4 * 1024 * 1024;
const DAY_MS = 86_400_000;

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

  const enabled = () =>
    db.orm.select().from(T).where(isNull(T.disabledAt)).orderBy(asc(T.id)).all();

  /** What a run finds out about one endpoint: its breaker first, then its server, then its model. */
  async function look(row: Row, signal: AbortSignal) {
    const trial = { startedAt: null };
    const breaker = { db, endpointId: row.id, connection: row, trial, now, log };
    const open = persistedBreaker(breaker).windowOpen();
    const key = readKey(secrets, row);
    const answer = open || key === 'unreadable' ? null : await ask(row, key, signal);
    const asks =
      healthOf(row.health)?.down === true && row.workedAt === null && answer === 'answered';
    const probed = asks && key !== 'unreadable' && (await probe(row, key, signal));
    let reason: DownReason | null = null;
    if (open) reason = 'breaker_open';
    else if (key === 'unreadable') reason = 'key_unreadable';
    else if (answer === 'refused') reason = 'key_refused';
    else if (answer === 'unreachable') reason = 'unreachable';
    return { row, reason, probed };
  }
  type Seen = Awaited<ReturnType<typeof look>> & { readonly missedOnce: boolean };

  /** The endpoint's state after this run, and the call that worked, unless something newer is known. */
  function judge(current: Row, { row, reason, probed, missedOnce }: Seen, at: number) {
    const was = healthOf(current.health);
    const { workedAt } = current;
    const after = { workedAt: reason !== null && workedAt === row.workedAt ? null : workedAt };
    // One run that could not reach it is not evidence yet, of an outage or of a recovery.
    if (missedOnce) return { ...after, health: was };
    // Nothing found against an endpoint that is down is not yet a recovery.
    const down = reason !== null || (was?.down === true && !probed && workedAt === null);
    if (down !== (was?.down ?? false)) {
      const told = was?.told ?? false;
      // The keys in the schema's order: a state that has not changed is not written again.
      const next: HealthState = { down, reason, since: iso(at), told };
      if (was?.leftOut) next.leftOut = true;
      return { ...after, health: down || told ? next : null };
    }
    return { ...after, health: was === null ? null : { ...was, reason: reason ?? was.reason } };
  }

  /** How many notices of the last 24 hours said "back": each key begins with its instant. */
  function backsToday(at: number): number {
    const E = schema.notificationEvent;
    const row = db.orm
      .select({ n: count() })
      .from(E)
      .where(
        and(
          eq(E.profileId, DEFAULT_PROFILE_ID),
          gt(E.key, `${NOTICE_KEY}${iso(at - DAY_MS)};`),
          lt(E.key, `${NOTICE_KEY}${iso(at + DAY_MS)}`),
          notLike(E.key, '%:up='),
        ),
      )
      .get();
    return row?.n ?? 0;
  }

  /** What the run comes to: the rows to write and the notice that is due. It only reads. */
  function plan(found: ReadonlyMap<number, Seen>, at: number) {
    const writes = new Map<number, Pick<Row, 'workedAt' | 'health'>>();
    const members: Member[] = [];
    for (const row of db.orm.select().from(T).orderBy(asc(T.id)).all()) {
      const { id, role, workedAt, health } = row;
      if (row.disabledAt !== null) continue;
      const seen = found.get(id);
      // Switched off, deleted or pointed elsewhere while it was asked: the answer is not about it.
      const isSeen = seen !== undefined && sameConnection(row, seen.row);
      const after = isSeen ? judge(row, seen, at) : { workedAt, health: healthOf(health) };
      let state = after.health;
      // A clock set back to before it began: how long it has stood is not known. A "down" has waited
      // long enough, and is told now; a "back" begins now, or its wait would last as long again.
      // Ahead by minutes at most (time sync, and the slot run again): it has only just begun.
      const ahead = state === null ? 0 : Date.parse(state.since) - at;
      if (state !== null && ahead > 0) {
        const over = state.down && ahead > SLACK_MS;
        state = { ...state, since: iso(over ? at - LATER_CHANGE_MS : at) };
      }
      if (after.workedAt !== workedAt || JSON.stringify(state) !== JSON.stringify(health)) {
        writes.set(id, { workedAt: after.workedAt, health: state });
      }
      const server = new URL(row.baseUrl).origin;
      const name = row.name ?? `endpoint ${id}`;
      const missedOnce = isSeen && seen.missedOnce;
      members.push({ id, server, role, name, state, seen: isSeen, missedOnce });
    }
    const down = members.filter((m) => m.seen && m.state?.down === true).map((m) => m.id);
    return { writes, down, notice: noticeDue(members, backsToday(at), at) };
  }

  /** Writes what the run found and records the notice it makes due, in one transaction. */
  function record(found: ReadonlyMap<number, Seen>): { down: number[]; notices: number } {
    const at = now();
    const { writes, down, notice } = plan(found, at);
    const save = (id: number, set: Partial<Pick<Row, 'workedAt' | 'health'>>) =>
      db.orm.update(T).set(set).where(eq(T.id, id)).run();
    for (const [id, set] of writes) save(id, set);
    if (notice === null) return { down, notices: 0 };
    const { downs, ups, still, text } = notice;
    const ids = (of: readonly Member[]) => of.map((m) => m.id).join();
    // Two at one instant (a clock set back) are two notices.
    for (let ms = at; ; ms += 1) {
      const key = `${NOTICE_KEY}${iso(ms)}:down=${ids(downs)}:up=${ids(ups)}`;
      const event = { kind: 'system', key, text, createdAt: iso(at) } as const;
      const recorded = recordEventInTransaction(db, { profileId: DEFAULT_PROFILE_ID, event, now });
      if (!recorded.created) continue;
      replaceWaitingHealth(db, recorded.event.id);
      break;
    }
    for (const { id } of ups) save(id, { health: null });
    const named = new Set([...downs, ...still].map((m) => m.id));
    // The switched off ones too: this notice leaves them out, and they can be on again.
    for (const { id, health } of db.orm.select().from(T).all()) {
      const state = healthOf(health);
      if (state === null) continue;
      const { leftOut: _, ...rest } = state;
      if (named.has(id)) save(id, { health: { ...rest, told: true } });
      else if (state.told) save(id, { health: { ...rest, leftOut: true } });
    }
    for (const { id } of downs) log(`llm: health_down endpoint=${id}`);
    for (const { id } of ups) log(`llm: health_up endpoint=${id}`);
    return { down, notices: 1 };
  }

  return {
    name: LLM_HEALTH_JOB_NAME,
    cron: options.cron ?? '*/15 * * * *',
    deadlineMs: 3 * 60_000,
    networkGate: true,
    handler: async ({ signal }) => {
      const rows = enabled();
      // A connection no longer read (moved, switched off, deleted) loses its count.
      const read = new Set(rows.map(connectionKey));
      for (const id of misses.keys()) if (!read.has(id)) misses.delete(id);
      // The breakers as the run begins, and every endpoint at once: one that hangs holds up the run by
      // its own limits, not by one limit for each. Then judged and recorded in a fixed order.
      const found = new Map<number, Seen>();
      const failed: unknown[] = [];
      // A run that is cut ends at once: whatever is out lets go with the signal, whether or not its
      // transport does.
      await Promise.all(
        rows.map(async (row) => {
          try {
            const seen = await look(row, signal);
            // What ends after the cut was ended by it, and shows nothing.
            if (signal.aborted) return;
            const id = connectionKey(row);
            const missed = seen.reason === 'unreachable' ? (misses.get(id) ?? 0) + 1 : 0;
            misses.set(id, missed);
            found.set(row.id, { ...seen, missedOnce: missed === 1 });
          } catch (error) {
            // One endpoint's failure must not cost the others their verdict. The name only.
            const name = error instanceof Error ? error.name : 'unknown';
            log(`llm: health_look_failed endpoint=${row.id} error=${name}`);
            failed.push(error);
          }
        }),
      );
      if (failed.length > 0 && failed.length === rows.length) throw failed[0];
      const checked = found.size;
      // Most runs change nothing, and need no lock.
      const { writes, down, notice } = plan(found, now());
      if (writes.size === 0 && notice === null) return { checked, down, notices: 0 };
      return { checked, ...immediate(db, () => record(found)) };
    },
  };
}
