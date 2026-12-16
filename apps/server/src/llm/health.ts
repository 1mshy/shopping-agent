// The scheduled model health check (S§5.7 "Reliability": "a scheduled deterministic probe that
// raises a normal system notification when the model is down"; P§2 exit criterion "Model outage
// drill": the notification fires once). Deterministic, and never a model call: for each enabled
// endpoint, down means its breaker is open, its stored key cannot be decrypted, or the cheapest
// keyed request on its wire, one that costs no tokens (the model record on the Messages wire,
// `/models` on Chat Completions), is answered 401, or cannot connect or times out on two runs in a
// row on the same connection (its creation, wire, base URL, model and key; counted in memory, so a
// restart or a change of any of them starts the count again; one such run is not evidence either
// way). Any other answer (a gateway's 403 on a side door, a 404, a 5xx) is not taken as down: the
// breaker hears real calls.
//
// One system notification when an endpoint goes from up to down, none while it stays down, and
// one "back" notice when it recovers. The once-only state is the outbox's own audit trail: each
// notice's stable key names the endpoint (id and creation instant, so a reused id is another
// endpoint), a sequence number and the state, and the latest such key is the state notified last.
// It survives a restart and needs no column. The text names the endpoint (at most 100 characters
// of its name, on one line) and its role, never its URL or its key.
import { type Database, DEFAULT_PROFILE_ID, schema } from '@agentic-dasher/db';
import { ChatCompletionsAdapter, MessagesAdapter, type ProbeFetch } from '@agentic-dasher/llm';
import { and, desc, eq, isNull, like } from 'drizzle-orm';
import { recordEvent } from '../notify/record.ts';
import type { JobDefinition } from '../scheduler/index.ts';
import type { SecretBox } from '../secrets/index.ts';
import { capabilitiesOf, connectionKey, type Row, readKey, T } from './store.ts';

export const LLM_HEALTH_JOB_NAME = 'llm-health';
/** Each endpoint's request: short, so four roles fit well inside the run's deadline. */
export const LLM_HEALTH_REQUEST_MS = 10_000;
const MAX_MODELS_BYTES = 4 * 1024 * 1024;

type Down = 'breaker_open' | 'key_unreadable' | 'unreachable' | 'key_refused';
const WORDS: Record<Down, string> = {
  breaker_open: 'its last calls failed',
  key_unreadable: 'its stored key cannot be decrypted, so enter it again',
  unreachable: 'it cannot be reached',
  key_refused: 'it refused the stored key',
};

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

  async function downReason(row: Row, signal: AbortSignal): Promise<Down | null> {
    if (row.breakerOpenUntil !== null && Date.parse(row.breakerOpenUntil) > now()) {
      return 'breaker_open';
    }
    const key = readKey(secrets, row);
    if (key === 'unreadable') return 'key_unreadable';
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
    if (r.ok || signal.aborted) return null;
    const { kind, status } = r.failure;
    if (kind === 'auth' && status === 401) return 'key_refused';
    return (kind === 'network' && status === null) || kind === 'timeout' ? 'unreachable' : null;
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
      const rows = db.orm.select().from(T).where(isNull(T.disabledAt)).all();
      // A connection no longer read (moved, switched off, deleted) loses its count.
      const read = new Set(rows.map(connectionKey));
      for (const k of misses.keys()) if (!read.has(k)) misses.delete(k);
      const down: number[] = [];
      let notices = 0;
      for (const row of rows) {
        if (context.signal.aborted) break;
        const reason = await downReason(row, context.signal);
        if (context.signal.aborted) break;
        const id = connectionKey(row);
        const missed = reason === 'unreachable' ? (misses.get(id) ?? 0) + 1 : 0;
        misses.set(id, missed);
        // One run that could not reach it is not evidence yet, of an outage or of a recovery.
        if (missed === 1) continue;
        const last = notified(row);
        if (reason !== null) down.push(row.id);
        if ((reason !== null) === last.down) continue;
        const name = [...(row.name ?? `endpoint ${row.id}`).replace(/[\p{Cc}\u2028\u2029]+/gu, ' ')]
          .slice(0, 100)
          .join('');
        const said = `The ${row.role} model "${name}"`;
        const text =
          reason === null
            ? `${said} is back.`
            : `${said} is down: ${WORDS[reason]}. Model-assisted steps use rules only until it is back.`;
        const key = `${last.prefix}${last.count + 1}:${reason === null ? 'up' : 'down'}`;
        recordEvent(db, {
          profileId: DEFAULT_PROFILE_ID,
          event: { kind: 'system', key, text },
          now,
        });
        notices += 1;
        options.log?.(`llm: health_${reason === null ? 'up' : 'down'} endpoint=${row.id}`);
      }
      return { checked: rows.length, down, notices };
    },
  };
}
