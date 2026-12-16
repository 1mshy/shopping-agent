// The LLM endpoint service (S§4.4 llm_endpoint, S§5.7, S§5.12 LLM step, S§5.13): saves endpoints
// with their key encrypted, runs the capability probe on save and on demand (never from a job),
// keeps the probe's record and prices editable by hand, holds at most one enabled endpoint per
// role, and hands later units the adapter, record, prices and breaker for a role.
//
// Rules a reviewer should find here:
// - The key is stored only as a SecretBox ciphertext bound to the row, its wire and base URL
//   (store.ts keyContext); no view, error, log line or probe exchange carries it.
// - Changing the wire or the base URL clears the stored key unless the same request brings one.
// - An endpoint is enabled only by a passing probe (or the person, once it holds a record); a
//   probe that fails as a whole leaves the endpoint saved and switched off, with the reason.
// - A probe never silently overwrites a record the endpoint already holds: it returns the
//   difference for the person to apply (PUT …/record). A change of wire, base URL or model is a
//   new endpoint as far as the record goes: its record and prices are replaced.
import type { EndpointBreaker } from '@agentic-dasher/agent';
import type { Database } from '@agentic-dasher/db';
import {
  EndpointKey,
  MessagesAdapter,
  PROBE_DEADLINE_MS,
  type ProbeExchange,
  type ProbeFetch,
  type ProbeResult,
  probeEndpoint,
  type WireAdapter,
  type WireEndpoint,
} from '@agentic-dasher/llm';
import {
  type EndpointCapabilities,
  type EndpointPrices,
  LLM_ENDPOINT_ROLES,
  type LlmEndpointRole,
  UNKNOWN_CAPABILITIES,
} from '@agentic-dasher/shared';
import { and, asc, eq, isNull, ne } from 'drizzle-orm';
import { z } from 'zod';
import { immediate } from '../notify/store.ts';
import type { SecretBox } from '../secrets/index.ts';
import { createSettingsService, defineSetting } from '../settings/index.ts';
import { persistedBreaker } from './breaker.ts';
import {
  adapterFor,
  BREAKER_RESET,
  CreateInput,
  capabilitiesOf,
  checkTarget,
  EnableInput,
  type EndpointView,
  iso,
  keyContext,
  LlmError,
  MESSAGES_BASE_URL,
  ModelsInput,
  parse,
  priceColumns,
  pricesOf,
  RecordInput,
  type Row,
  readKey,
  rowById,
  SERVED_WIRES,
  T,
  UpdateInput,
  viewOf,
} from './store.ts';

/**
 * The prefill from public model lists (owner decision 6): on by default, `LLM_PREFILL=false` or a
 * database value turns it off. Read through the settings service over this one definition.
 */
export const LLM_PREFILL_SETTING = defineSetting({
  key: 'llm.prefill',
  schema: z.boolean(),
  default: true,
  env: 'LLM_PREFILL',
  description:
    'Fill a context size, output cap or price the endpoint does not report from models.dev or OpenRouter (never with the key).',
});

/** The wizard's model list: its own short limit. */
export const MODEL_LIST_MS = 10_000;

/** What a later unit gets for a role: the harness's RunEndpoint and the row's facts. */
export interface ServedEndpoint {
  readonly adapter: WireAdapter;
  /** The adapter's view of the row; its key is an EndpointKey, which never prints. */
  readonly endpoint: WireEndpoint;
  readonly role: LlmEndpointRole;
  readonly prices: EndpointPrices | null;
  readonly breaker: EndpointBreaker;
  readonly capabilities: EndpointCapabilities;
  readonly endpointId: number;
  readonly model: string;
  readonly wire: (typeof SERVED_WIRES)[number];
}

export interface Difference {
  readonly field: string;
  readonly stored: unknown;
  readonly probed: unknown;
}

/** A probe's outcome as the routes return it, scrubbed of the key once more. */
export type ProbeView =
  | {
      readonly ok: true;
      /** Whether its record and prices were stored; if not, `difference` says what differs. */
      readonly applied: boolean;
      readonly difference: readonly Difference[] | null;
      readonly sources: Extract<ProbeResult, { ok: true }>['sources'];
      /** Prices with a note (a card the list states but the record cannot hold) are incomplete. */
      readonly prices: { readonly incomplete: boolean; readonly note: string | null };
      readonly steps: Extract<ProbeResult, { ok: true }>['steps'];
      readonly prefill: readonly ProbeExchange[];
      readonly spend: Extract<ProbeResult, { ok: true }>['spend'];
    }
  | Omit<Extract<ProbeResult, { ok: false }>, never>;

export interface SaveResult<P = ProbeView> {
  readonly endpoint: EndpointView;
  readonly probe: P;
}

export interface LlmHealth {
  readonly [role: string]: { readonly configured: boolean; readonly breakerOpen: boolean };
}

export interface LlmServiceDeps {
  readonly db: Database;
  readonly secrets: SecretBox;
  readonly now: () => number;
  /** The environment the prefill setting falls back to. */
  readonly env?: Readonly<Record<string, string | undefined>>;
  /** The endpoints' transport (tests script it); the global fetch by default. */
  readonly fetch?: ProbeFetch;
  /** The public model lists' transport, never given a key; the global fetch by default. */
  readonly prefillFetch?: ProbeFetch;
  readonly probeDeadlineMs?: number;
  /** Lines by code with ids, never a key, a URL or a provider's text. */
  readonly log?: (line: string) => void;
}

export function createLlmService(deps: LlmServiceDeps) {
  const { db, secrets, now } = deps;
  const log = deps.log ?? ((line: string) => console.warn(line));
  const settings = createSettingsService({
    db,
    secrets,
    env: deps.env ?? {},
    definitions: [LLM_PREFILL_SETTING] as const,
  });
  const cache = new Map<number, { stamp: string; served: ServedEndpoint }>();
  const warned = new Set<string>();

  const must = (id: number): Row => {
    const row = rowById(db, id);
    if (row === undefined) throw new LlmError('not_found', 'no such endpoint');
    return row;
  };
  const view = (id: number) => viewOf(must(id), secrets);
  /** A later instant than the row's last change, so a cache keyed on it always sees a change. */
  const bump = (row: Row) => iso(Math.max(now(), Date.parse(row.updatedAt ?? '') + 1 || 0));
  const cancelled = () => new LlmError('invalid', 'the probe was cancelled; nothing was saved');

  const tx = <X>(fn: () => X): X => {
    try {
      return immediate(db, fn);
    } catch (error) {
      for (let e: unknown = error; e instanceof Error; e = e.cause) {
        if (/UNIQUE constraint failed: llm_endpoint\.role/.test(e.message)) throw roleTaken();
      }
      throw error;
    }
  };
  const roleTaken = () =>
    new LlmError('conflict', 'another endpoint serves this role: send replace to swap', ['role']);
  const servingOther = (role: LlmEndpointRole, id: number | null) =>
    db.orm
      .select({ id: T.id })
      .from(T)
      .where(and(eq(T.role, role), isNull(T.disabledAt), ...(id === null ? [] : [ne(T.id, id)])))
      .get();
  const roleFree = (role: LlmEndpointRole, id: number | null) => {
    if (servingOther(role, id) !== undefined) throw roleTaken();
  };
  const switchOff = (role: LlmEndpointRole, id: number | null, t: string) => {
    const other = servingOther(role, id);
    if (other !== undefined) {
      db.orm.update(T).set({ disabledAt: t, updatedAt: t }).where(eq(T.id, other.id)).run();
    }
  };
  /** The row has not changed since it was read (another request may have saved meanwhile). */
  const unchanged = (row: Row) => {
    if (must(row.id).updatedAt !== row.updatedAt) {
      throw new LlmError('conflict', 'the endpoint changed meanwhile: read it again');
    }
  };

  function probe(
    t: { wire: string; baseUrl: string; model: string; key: EndpointKey | null },
    signal: AbortSignal,
  ): Promise<ProbeResult> {
    return probeEndpoint({
      wire: t.wire === 'anthropic_messages' ? 'anthropic_messages' : 'chat_completions',
      baseUrl: t.baseUrl,
      model: t.model,
      key: t.key,
      signal,
      deadlineMs: deps.probeDeadlineMs ?? PROBE_DEADLINE_MS,
      prefill: settings.get('llm.prefill'),
      ...(deps.fetch === undefined ? {} : { fetch: deps.fetch }),
      ...(deps.prefillFetch === undefined ? {} : { prefillFetch: deps.prefillFetch }),
    });
  }

  const record = (r: Extract<ProbeResult, { ok: true }>, t: string) => ({
    capabilities: r.capabilities,
    capabilitiesProbedAt: t,
    ...priceColumns(r.prices),
  });
  const holdsRecord = (row: Row) => row.capabilities !== null || pricesOf(row) !== null;

  function difference(row: Row, r: Extract<ProbeResult, { ok: true }>): Difference[] {
    const stored = capabilitiesOf(row);
    const out: Difference[] = [];
    for (const k of Object.keys(UNKNOWN_CAPABILITIES) as (keyof EndpointCapabilities)[]) {
      if (JSON.stringify(stored[k]) !== JSON.stringify(r.capabilities[k])) {
        out.push({ field: `capabilities.${k}`, stored: stored[k], probed: r.capabilities[k] });
      }
    }
    const prices = pricesOf(row);
    if (JSON.stringify(prices) !== JSON.stringify(r.prices)) {
      out.push({ field: 'prices', stored: prices, probed: r.prices });
    }
    return out;
  }

  function probeView(
    r: ProbeResult,
    key: EndpointKey | null,
    applied: boolean,
    diff: Difference[] | null,
  ): ProbeView {
    const scrub = <X>(v: X): X => (key === null ? v : scrubDeep(v, key));
    if (!r.ok) return scrub(r);
    const exchanges = [...r.prefill, ...r.steps.flatMap((s) => s.exchanges)];
    const notes = exchanges.map((e) => e.seen.priceNote).filter((n) => typeof n === 'string');
    const note = r.prices === null ? null : (notes[0] ?? null);
    return scrub({
      ok: true,
      applied,
      difference: diff,
      sources: r.sources,
      prices: { incomplete: note !== null, note },
      steps: r.steps,
      prefill: r.prefill,
      spend: r.spend,
    });
  }

  return {
    list: (): EndpointView[] =>
      db.orm
        .select()
        .from(T)
        .orderBy(asc(T.id))
        .all()
        .map((row) => viewOf(row, secrets)),

    get: (id: number): EndpointView => view(id),

    async create(input: unknown, signal: AbortSignal): Promise<SaveResult> {
      const i = parse(CreateInput, input);
      const baseUrl = i.baseUrl ?? (i.wire === 'anthropic_messages' ? MESSAGES_BASE_URL : null);
      if (baseUrl === null) throw new LlmError('invalid', 'a base URL is required', ['baseUrl']);
      const wire = checkTarget(i.wire, baseUrl, i.key !== undefined);
      if (i.enable && !i.replace) roleFree(i.role, null);
      const key = i.key === undefined ? null : new EndpointKey(i.key);
      const r = await probe({ wire, baseUrl, model: i.model, key }, signal);
      if (!r.ok && r.reason === 'aborted') throw cancelled();
      const t = iso(now());
      const on = r.ok && i.enable;
      const id = tx(() => {
        if (on && i.replace) switchOff(i.role, null, t);
        const row = db.orm
          .insert(T)
          .values({
            baseUrl,
            modelId: i.model,
            role: i.role,
            wire,
            name: i.name,
            createdAt: t,
            updatedAt: t,
            disabledAt: on ? null : t,
            ...BREAKER_RESET,
            ...(r.ok ? record(r, t) : {}),
          })
          .returning()
          .get();
        if (key !== null) {
          const authEnc = secrets.encrypt(key.reveal(), keyContext(row));
          db.orm.update(T).set({ authEnc }).where(eq(T.id, row.id)).run();
        }
        return row.id;
      });
      return { endpoint: view(id), probe: probeView(r, key, r.ok, null) };
    },

    async update(
      id: number,
      input: unknown,
      signal: AbortSignal,
    ): Promise<SaveResult<ProbeView | null>> {
      const row = must(id);
      const i = parse(UpdateInput, input);
      const asked = i.wire ?? row.wire ?? '';
      const baseUrl = i.baseUrl ?? row.baseUrl;
      const model = i.model ?? row.modelId;
      const role = i.role ?? row.role;
      const moved = asked !== row.wire || baseUrl !== row.baseUrl;
      const connection = moved || model !== row.modelId;
      // The key: given (or removed) by this request, else cleared by a move, else the stored one.
      const stored = readKey(secrets, row);
      const newKey = i.key !== undefined || moved;
      const key =
        i.key != null ? new EndpointKey(i.key) : newKey || stored === 'unreadable' ? null : stored;
      const wire = checkTarget(
        asked,
        baseUrl,
        key !== null || (!newKey && stored === 'unreadable'),
      );
      const enabled = row.disabledAt === null;
      if (enabled && role !== row.role && !i.replace) roleFree(role, id);
      const r =
        connection || i.key !== undefined
          ? await probe({ wire, baseUrl, model, key }, signal)
          : null;
      if (r !== null && !r.ok && r.reason === 'aborted') throw cancelled();
      const apply = r?.ok === true && (connection || !holdsRecord(row));
      const diff = r?.ok === true && !apply ? difference(row, r) : null;
      tx(() => {
        unchanged(row);
        const t = bump(row);
        const on = enabled && (r === null || r.ok);
        if (on && role !== row.role && i.replace) switchOff(role, id, t);
        const placed = { id, createdAt: row.createdAt, wire, baseUrl };
        db.orm
          .update(T)
          .set({
            name: i.name ?? row.name,
            wire,
            baseUrl,
            modelId: model,
            role,
            updatedAt: t,
            disabledAt: on ? null : (row.disabledAt ?? t),
            ...(connection
              ? { capabilities: null, capabilitiesProbedAt: null, ...priceColumns(null) }
              : {}),
            ...(apply && r?.ok ? record(r, t) : {}),
            ...(newKey
              ? { authEnc: key === null ? null : secrets.encrypt(key.reveal(), keyContext(placed)) }
              : {}),
            ...(newKey || connection ? BREAKER_RESET : {}),
          })
          .where(eq(T.id, id))
          .run();
      });
      return { endpoint: view(id), probe: r === null ? null : probeView(r, key, apply, diff) };
    },

    remove(id: number): void {
      must(id);
      db.orm.delete(T).where(eq(T.id, id)).run();
      cache.delete(id);
    },

    enable(id: number, input: unknown): EndpointView {
      const i = parse(EnableInput, input ?? {});
      const row = must(id);
      if (row.disabledAt === null) return viewOf(row, secrets);
      if (row.capabilities === null) {
        throw new LlmError('invalid', 'the endpoint has no capability record: probe it first');
      }
      if (readKey(secrets, row) === 'unreadable') {
        throw new LlmError('invalid', 'the stored key cannot be decrypted: enter it again', [
          'key',
        ]);
      }
      if (!i.replace) roleFree(row.role, id);
      tx(() => {
        unchanged(row);
        const t = bump(row);
        if (i.replace) switchOff(row.role, id, t);
        db.orm.update(T).set({ disabledAt: null, updatedAt: t }).where(eq(T.id, id)).run();
      });
      return view(id);
    },

    disable(id: number): EndpointView {
      const row = must(id);
      if (row.disabledAt === null) {
        const t = bump(row);
        db.orm.update(T).set({ disabledAt: t, updatedAt: t }).where(eq(T.id, id)).run();
      }
      return view(id);
    },

    /** "Probe again": fills an empty record, else returns what differs from the stored one. */
    async probe(id: number, signal: AbortSignal): Promise<SaveResult> {
      const row = must(id);
      const key = readKey(secrets, row);
      if (key === 'unreadable') {
        throw new LlmError('invalid', 'the stored key cannot be decrypted: enter it again', [
          'key',
        ]);
      }
      const r = await probe(
        { wire: row.wire ?? '', baseUrl: row.baseUrl, model: row.modelId, key },
        signal,
      );
      if (!r.ok && r.reason === 'aborted') throw cancelled();
      const apply = r.ok && !holdsRecord(row);
      if (apply) {
        tx(() => {
          unchanged(row);
          const t = bump(row);
          db.orm
            .update(T)
            .set({ ...record(r, t), updatedAt: t })
            .where(eq(T.id, id))
            .run();
        });
      }
      return {
        endpoint: view(id),
        probe: probeView(r, key, apply, r.ok && !apply ? difference(row, r) : null),
      };
    },

    /** The person's edit of the capability record or the prices (validated, stored as given). */
    editRecord(id: number, input: unknown): EndpointView {
      const i = parse(RecordInput, input);
      const row = must(id);
      tx(() => {
        db.orm
          .update(T)
          .set({
            ...(i.capabilities === undefined ? {} : { capabilities: i.capabilities }),
            ...(i.prices === undefined ? {} : priceColumns(i.prices)),
            updatedAt: bump(must(id)),
          })
          .where(eq(T.id, row.id))
          .run();
      });
      return view(id);
    },

    /** The wizard's "Anthropic (Claude)" choice: the models a key can use. The key is not kept. */
    async listModels(input: unknown, signal: AbortSignal) {
      const i = parse(ModelsInput, input);
      const adapter = new MessagesAdapter(deps.fetch === undefined ? {} : { fetch: deps.fetch });
      const endpoint = {
        baseUrl: MESSAGES_BASE_URL,
        model: '',
        key: new EndpointKey(i.key),
        capabilities: UNKNOWN_CAPABILITIES,
      };
      const r = await adapter.listModels(endpoint, {
        signal,
        deadlineAt: Date.now() + MODEL_LIST_MS,
      });
      if (!r.ok) {
        if (r.failure.kind === 'auth')
          throw new LlmError('refused', 'the key was refused', ['key']);
        throw new LlmError('unavailable', `the model list could not be read (${r.failure.kind})`);
      }
      return r.value.map((m) => ({ id: m.id, displayName: m.displayName ?? m.id }));
    },

    /** The endpoint serving a role, or null (the search then runs on rules only). */
    forRole(role: LlmEndpointRole): ServedEndpoint | null {
      const row = db.orm
        .select()
        .from(T)
        .where(and(eq(T.role, role), isNull(T.disabledAt)))
        .get();
      const wire = SERVED_WIRES.find((w) => w === row?.wire);
      if (row === undefined || wire === undefined) return null;
      const stamp = `${row.createdAt}|${row.updatedAt}`;
      const hit = cache.get(row.id);
      if (hit?.stamp === stamp) return hit.served;
      const key = readKey(secrets, row);
      if (key === 'unreadable') {
        if (!warned.has(`${row.id}|${stamp}`)) log(`llm: key_unreadable endpoint=${row.id}`);
        warned.add(`${row.id}|${stamp}`);
        return null;
      }
      if (key === null && wire === 'anthropic_messages') return null;
      const capabilities = capabilitiesOf(row);
      const served: ServedEndpoint = {
        adapter: adapterFor(wire, deps.fetch),
        endpoint: { baseUrl: row.baseUrl, model: row.modelId, key, capabilities },
        role,
        prices: pricesOf(row),
        breaker: persistedBreaker({ db, endpointId: row.id, now, log }),
        capabilities,
        endpointId: row.id,
        model: row.modelId,
        wire,
      };
      cache.set(row.id, { stamp, served });
      return served;
    },

    /** Per role, for /api/health (open): whether one is configured and its breaker open. No names. */
    health(): LlmHealth {
      const t = now();
      const rows = db.orm.select().from(T).where(isNull(T.disabledAt)).all();
      return Object.fromEntries(
        LLM_ENDPOINT_ROLES.map((role) => {
          const open = rows.find((r) => r.role === role)?.breakerOpenUntil ?? null;
          return [
            role,
            {
              configured: rows.some((r) => r.role === role),
              breakerOpen: open !== null && Date.parse(open) > t,
            },
          ];
        }),
      );
    },
  };
}

export type LlmService = ReturnType<typeof createLlmService>;

/** Every string in a JSON-like value with the key scrubbed out. */
function scrubDeep<X>(value: X, key: EndpointKey): X {
  if (typeof value === 'string') return key.scrub(value) as X;
  if (Array.isArray(value)) return value.map((v) => scrubDeep(v, key)) as X;
  if (typeof value === 'object' && value !== null) {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, scrubDeep(v, key)])) as X;
  }
  return value;
}
