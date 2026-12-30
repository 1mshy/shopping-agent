// The LLM endpoint service (S§4.4 llm_endpoint, S§5.7, S§5.12 LLM step, S§5.13): saves endpoints
// with their key encrypted, runs the capability probe on save and on demand (never from a job),
// keeps the probe's record and prices editable by hand, holds at most one enabled endpoint per
// role, and hands later units the adapter, record, prices and breaker for a role.
//
// Rules a reviewer should find here:
// - The key is stored only as a SecretBox ciphertext bound to the row, its wire and base URL
//   (store.ts keyContext); no view, error, log line or probe exchange carries it, in any encoding.
// - Changing the wire or the base URL clears the stored key unless the same request brings one.
// - Create: a probe that fails as a whole saves the endpoint switched off, with the reason, so a
//   typo can be fixed without entering everything again. Update: a change that needs a probe is
//   applied only if the probe passes; otherwise nothing about the row changes but a switch-off
//   sent with it, dropped only when the whole request is refused 409 because the row changed during
//   the probe. Removing the key alone needs no probe: it is applied and switches the endpoint off,
//   and switching it on again needs a probe that passes.
// - The record meta's strings are scrubbed of the key before they are stored and when shown.
// - A probe never silently overwrites a record the endpoint already holds: it returns the
//   difference for the person to apply (PUT …/record). A change of wire, base URL or model is a
//   new endpoint as far as the record goes: its record and prices are replaced.
// - Prices a public list could not state whole are kept marked incomplete and never served as
//   prices until the person confirms or corrects them.
// - One save at a time per role in this process: a second is refused before anything is sent.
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
  EndpointFigureSource,
  type EndpointPrices,
  EndpointProbeFailure,
  type EndpointRecordMeta,
  LLM_ENDPOINT_ROLES,
  type LlmEndpointRole,
  UNKNOWN_CAPABILITIES,
} from '@agentic-dasher/shared';
import { and, asc, eq, isNull, ne } from 'drizzle-orm';
import { immediate } from '../notify/store.ts';
import type { SecretBox } from '../secrets/index.ts';
import { persistedBreaker, type Trial } from './breaker.ts';
import { switchedOn } from './health-notice.ts';
import {
  adapterFor,
  BREAKER_RESET,
  CreateInput,
  capabilitiesOf,
  checkTarget,
  connectionKey,
  EnableInput,
  type EndpointView,
  iso,
  keyContext,
  LlmError,
  MESSAGES_BASE_URL,
  ModelsInput,
  metaOf,
  parse,
  priceColumns,
  pricesOf,
  RecordInput,
  type Row,
  readKey,
  rowById,
  SERVED_WIRES,
  scrubMeta,
  scrubText,
  T,
  UpdateInput,
  viewOf,
} from './store.ts';

/** The wizard's model list: its own short limit. */
export const MODEL_LIST_MS = 10_000;

/** What a later unit gets for a role: the harness's RunEndpoint and the row's facts. */
export interface ServedEndpoint {
  readonly adapter: WireAdapter;
  /** The adapter's view of the row; its key is an EndpointKey, which never prints. */
  readonly endpoint: WireEndpoint;
  readonly role: LlmEndpointRole;
  /** Null when unknown, or when the stored prices are marked incomplete (`pricesIncomplete`). */
  readonly prices: EndpointPrices | null;
  /** The stored prices are incomplete: the cost of a call is unknown until the person confirms them. */
  readonly pricesIncomplete: boolean;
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

type Passed = Extract<ProbeResult, { ok: true }>;

/** A probe's outcome as the routes return it, scrubbed of the key once more. */
export type ProbeView =
  | {
      readonly ok: true;
      /** Whether its record and prices were stored; if not, `difference` says what differs. */
      readonly applied: boolean;
      readonly difference: readonly Difference[] | null;
      readonly sources: Passed['sources'];
      /** Prices with a note (a card the list states but the record cannot hold) are incomplete. */
      readonly prices: { readonly incomplete: boolean; readonly note: string | null };
      readonly steps: Passed['steps'];
      readonly prefill: readonly ProbeExchange[];
      readonly spend: Passed['spend'];
    }
  | Extract<ProbeResult, { ok: false }>;

export interface SaveResult<P = ProbeView> {
  readonly endpoint: EndpointView;
  readonly probe: P;
}

/** An update's outcome: `applied` is false when its probe failed and nothing but a switch-off was. */
export type UpdateResult = SaveResult<ProbeView | null> & { readonly applied: boolean };

export interface LlmHealth {
  readonly [role: string]: { readonly configured: boolean; readonly breakerOpen: boolean };
}

export interface LlmServiceDeps {
  readonly db: Database;
  readonly secrets: SecretBox;
  readonly now: () => number;
  /** The breaker trials per connection; a fresh map by default (tests pass one to look in). */
  readonly trials?: Map<string, Trial>;
  /** The `llm.prefill` setting (owner decision 6); on when absent. */
  readonly prefill?: () => boolean;
  /** The endpoints' transport (tests script it); the global fetch by default. */
  readonly fetch?: ProbeFetch;
  /** The public model lists' transport, never given a key; the global fetch by default. */
  readonly prefillFetch?: ProbeFetch;
  readonly probeDeadlineMs?: number;
  /** Lines by code with ids, never a key, a URL or a provider's text. */
  readonly log?: (line: string) => void;
}

const NO_META: EndpointRecordMeta = {
  sources: { contextLength: null, maxOutputTokens: null, prices: null },
  prices: { incomplete: false, note: null },
  editedByHand: { capabilities: false, prices: false },
  lastProbe: null,
};

/** The prefill's price note of a probe that passed, when it returned prices. */
function priceNote(r: Passed): string | null {
  if (r.prices === null) return null;
  const exchanges = [...r.prefill, ...r.steps.flatMap((s) => s.exchanges)];
  const note = exchanges.map((e) => e.seen.priceNote).find((n) => typeof n === 'string');
  return typeof note === 'string' ? note.slice(0, 1000) : null;
}

export function createLlmService(deps: LlmServiceDeps) {
  const { db, secrets, now } = deps;
  const log = deps.log ?? ((line: string) => console.warn(line));
  const cache = new Map<number, { stamp: string; served: ServedEndpoint }>();
  /** The breaker's trial call per connection (store.ts connectionKey), shared by its objects. */
  const trials = deps.trials ?? new Map<string, Trial>();
  const warned = new Set<string>();
  /** Roles a create, an update or a probe is saving right now. */
  const saving = new Set<LlmEndpointRole>();

  const must = (id: number): Row => {
    const row = rowById(db, id);
    if (row === undefined) throw new LlmError('not_found', 'no such endpoint');
    return row;
  };
  const view = (id: number) => viewOf(must(id), secrets);
  /** A later instant than the row's last change, so a cache keyed on it always sees a change. */
  const bump = (row: Row) => iso(Math.max(now(), Date.parse(row.updatedAt ?? '') + 1 || 0));
  const cancelled = () => new LlmError('invalid', 'the probe was cancelled; nothing was saved');
  const changed = () => new LlmError('conflict', 'the endpoint changed meanwhile: read it again');

  const roleTaken = () =>
    new LlmError('conflict', 'another endpoint serves this role: send replace to swap', ['role']);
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
  const servingOther = (role: LlmEndpointRole, id: number | null) =>
    db.orm
      .select({ id: T.id })
      .from(T)
      .where(and(eq(T.role, role), isNull(T.disabledAt), ...(id === null ? [] : [ne(T.id, id)])))
      .get();
  const serving = (role: LlmEndpointRole) =>
    db.orm
      .select()
      .from(T)
      .where(and(eq(T.role, role), isNull(T.disabledAt)))
      .get();
  const roleFree = (role: LlmEndpointRole, id: number | null) => {
    if (servingOther(role, id) !== undefined) throw roleTaken();
  };
  /** Switches off the endpoint serving the role, its own stamp moved past the one it holds. */
  const switchOff = (role: LlmEndpointRole, id: number | null) => {
    const other = servingOther(role, id);
    if (other !== undefined) {
      const t = bump(must(other.id));
      db.orm.update(T).set({ disabledAt: t, updatedAt: t }).where(eq(T.id, other.id)).run();
    }
  };
  /** Switching on without a probe: a record, a readable key, and a last probe that passed. */
  const canEnable = (row: Row) => {
    if (row.capabilities === null) {
      throw new LlmError('invalid', 'the endpoint has no capability record: probe it first');
    }
    if (readKey(secrets, row) === 'unreadable') {
      throw new LlmError('invalid', 'the stored key cannot be decrypted: enter it again', ['key']);
    }
    if (metaOf(row)?.lastProbe?.ok !== true) {
      throw new LlmError('invalid', 'the endpoint has not passed a probe since: probe it first');
    }
  };
  /** The row has not changed since it was read (another request may have saved meanwhile). */
  const unchanged = (row: Row) => {
    if (must(row.id).updatedAt !== row.updatedAt) throw changed();
  };
  /** The form's `expectedUpdatedAt`, when given, is the row's. */
  const expected = (row: Row, at: string | undefined) => {
    if (at !== undefined && at !== row.updatedAt) throw changed();
  };
  /** Takes the roles for one save; refused at once while another save holds one of them. */
  const hold = (roles: readonly LlmEndpointRole[]) => {
    if (roles.some((r) => saving.has(r))) {
      throw new LlmError('conflict', 'another save for this role is running: try again', ['role']);
    }
    for (const r of roles) saving.add(r);
    return () => {
      for (const r of roles) saving.delete(r);
    };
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
      prefill: deps.prefill?.() ?? true,
      ...(deps.fetch === undefined ? {} : { fetch: deps.fetch }),
      ...(deps.prefillFetch === undefined ? {} : { prefillFetch: deps.prefillFetch }),
    });
  }

  /**
   * The columns a passing probe fills: the record, the prices, and what they cannot say, every
   * string of it scrubbed of the key (a price note copies server text, which can echo the key).
   */
  const record = (r: Passed, t: string, key: EndpointKey | null) => {
    const note = priceNote(r);
    const meta: EndpointRecordMeta = {
      sources: r.sources,
      prices: { incomplete: note !== null, note },
      editedByHand: { capabilities: false, prices: false },
      lastProbe: { ok: true, at: t },
    };
    return {
      capabilities: r.capabilities,
      capabilitiesProbedAt: t,
      ...priceColumns(r.prices),
      recordMeta: key === null ? meta : scrubMeta(meta, key),
    };
  };
  const probed = (row: Row, r: ProbeResult, t: string): EndpointRecordMeta => ({
    ...(metaOf(row) ?? NO_META),
    lastProbe: r.ok ? { ok: true, at: t } : { ok: false, reason: r.reason, at: t },
  });
  const holdsRecord = (row: Row) => row.capabilities !== null || pricesOf(row) !== null;

  function difference(row: Row, r: Passed): Difference[] {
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

  /**
   * The probe as the routes return it. Every string value is scrubbed of the key unless it is
   * exactly a word of the code's own vocabulary for its field, taken from the schemas that define
   * it (a figure's source, the failure reason, a difference's field), and is not the key itself in
   * any case; object keys, all of them the code's, are never rewritten. Any other string, all text
   * a server wrote among it, is scrubbed (P2-F5 item 6). A step's name has no exported list, so it
   * is scrubbed too: fail-safe.
   */
  function probeView(
    r: ProbeResult,
    key: EndpointKey | null,
    applied: boolean,
    diff: Difference[] | null,
  ): ProbeView {
    let view: ProbeView;
    if (r.ok) {
      const note = priceNote(r);
      view = {
        ok: true,
        applied,
        difference: diff,
        sources: r.sources,
        prices: { incomplete: note !== null, note },
        steps: r.steps,
        prefill: r.prefill,
        spend: r.spend,
      };
    } else view = r;
    if (key === null) return view;
    const secret = key.reveal().toLowerCase();
    const sources: ReadonlySet<string> = new Set(EndpointFigureSource.options);
    const reasons: ReadonlySet<string> = new Set(EndpointProbeFailure.options);
    const fields: ReadonlySet<string> = new Set([
      ...Object.keys(UNKNOWN_CAPABILITIES).map((k) => `capabilities.${k}`),
      'prices',
    ]);
    /** The vocabulary of the field at `path` (from the view's root), or null. */
    const vocabulary = (path: readonly (string | number)[]): ReadonlySet<string> | null => {
      const [a, b, c] = path;
      if (path.length === 1 && a === 'reason' && !view.ok) return reasons;
      if (path.length === 2 && a === 'sources' && view.ok) return sources;
      if (path.length === 3 && a === 'difference' && c === 'field' && view.ok) {
        return typeof b === 'number' ? fields : null;
      }
      return null;
    };
    const walk = (value: unknown, path: (string | number)[]): unknown => {
      if (typeof value === 'string') {
        const words = vocabulary(path);
        const kept = words?.has(value) === true && value.toLowerCase() !== secret;
        return kept ? value : scrubText(value, key);
      }
      if (Array.isArray(value)) return value.map((v, i) => walk(v, [...path, i]));
      if (typeof value === 'object' && value !== null) {
        return Object.fromEntries(
          Object.entries(value).map(([k, v]) => [k, walk(v, [...path, k])]),
        );
      }
      return value;
    };
    return walk(view, []) as ProbeView;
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
      const release = hold([i.role]);
      try {
        const key = i.key === undefined ? null : new EndpointKey(i.key);
        const r = await probe({ wire, baseUrl, model: i.model, key }, signal);
        if (!r.ok && r.reason === 'aborted') throw cancelled();
        const t = iso(now());
        const on = r.ok && i.enable;
        const id = tx(() => {
          if (on && i.replace) switchOff(i.role, null);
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
              ...(r.ok
                ? { ...record(r, t, key), workedAt: t }
                : {
                    recordMeta: { ...NO_META, lastProbe: { ok: false, reason: r.reason, at: t } },
                  }),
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
      } finally {
        release();
      }
    },

    /**
     * A change. One that needs a probe (wire, base URL, model or a new key) is applied only if the
     * probe passes; otherwise nothing changes but a switch-off sent with it, and the failure is
     * returned with `applied: false`. That switch-off is dropped only when the whole request is
     * refused 409 because the row changed while the probe ran. Removing the key alone (`key: null`)
     * needs no probe: it is
     * applied and switches the endpoint off, its last probe cleared, so switching it on again needs
     * a probe that passes. `enable` switches the endpoint on (a passing probe, or a record with a
     * last probe that passed) or off; absent, its state is kept.
     */
    async update(id: number, input: unknown, signal: AbortSignal): Promise<UpdateResult> {
      const row = must(id);
      const i = parse(UpdateInput, input);
      expected(row, i.expectedUpdatedAt);
      const asked = i.wire ?? row.wire ?? '';
      const baseUrl = i.baseUrl ?? row.baseUrl;
      const model = i.model ?? row.modelId;
      const role = i.role ?? row.role;
      const moved = asked !== row.wire || baseUrl !== row.baseUrl;
      const connection = moved || model !== row.modelId;
      // A removal: `key: null` on a row that holds one (on a row with none it changes nothing).
      const removal = i.key === null && row.authEnc !== null;
      // The key: given (or removed) by this request, else cleared by a move, else the stored one.
      const stored = readKey(secrets, row);
      const newKey = i.key != null || removal || moved;
      const key =
        i.key != null ? new EndpointKey(i.key) : newKey || stored === 'unreadable' ? null : stored;
      const wire = checkTarget(
        asked,
        baseUrl,
        key !== null || (!newKey && stored === 'unreadable'),
      );
      const enabled = row.disabledAt === null;
      const needsProbe = connection || i.key != null;
      // The key removed and nothing probed: the endpoint goes off until a probe passes.
      const unprobed = removal && !needsProbe;
      if (unprobed && i.enable === true) {
        throw new LlmError(
          'invalid',
          'removing the key switches the endpoint off: probe it, then switch it on',
          ['enable'],
        );
      }
      const on = unprobed ? false : (i.enable ?? enabled);
      if (on && !enabled && !needsProbe) canEnable(row);
      if (on && (role !== row.role || !enabled) && !i.replace) roleFree(role, id);
      const release = hold([...new Set([row.role, role])]);
      try {
        const r = needsProbe ? await probe({ wire, baseUrl, model, key }, signal) : null;
        // A failed (or cancelled) probe changes nothing but a switch-off, dropped only with the whole
        // request when the row changed during the probe (409).
        if (r !== null && !r.ok) {
          if (!on && enabled) {
            tx(() => {
              unchanged(row);
              const t = bump(row);
              db.orm.update(T).set({ disabledAt: t, updatedAt: t }).where(eq(T.id, id)).run();
            });
          }
          return { endpoint: view(id), probe: probeView(r, key, false, null), applied: false };
        }
        const apply = r !== null && (connection || !holdsRecord(row));
        const diff = r !== null && !apply ? difference(row, r) : null;
        const meta = (t: string) => {
          if (r !== null) return apply ? record(r, t, key) : { recordMeta: probed(row, r, t) };
          if (unprobed) return { recordMeta: { ...(metaOf(row) ?? NO_META), lastProbe: null } };
          return {};
        };
        tx(() => {
          unchanged(row);
          const t = bump(row);
          if (on && i.replace) switchOff(role, id);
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
              ...meta(t),
              ...(newKey
                ? {
                    authEnc:
                      key === null
                        ? null
                        : secrets.encrypt(
                            key.reveal(),
                            keyContext({ id, createdAt: row.createdAt, wire, baseUrl }),
                          ),
                  }
                : {}),
              ...(newKey || connection ? BREAKER_RESET : {}),
              ...(on && !enabled ? switchedOn(must(id).health, t) : {}),
              // A probe that passed is model calls that worked (S§5.7 "The health check").
              ...(r === null ? {} : { workedAt: t }),
            })
            .where(eq(T.id, id))
            .run();
        });
        return {
          endpoint: view(id),
          probe: r === null ? null : probeView(r, key, apply, diff),
          applied: true,
        };
      } finally {
        release();
      }
    },

    remove(id: number): void {
      must(id);
      db.orm.delete(T).where(eq(T.id, id)).run();
      cache.delete(id);
      // Its connections' trials: the key's first element is the row's id (connectionKey).
      for (const k of trials.keys()) if (JSON.parse(k)[0] === id) trials.delete(k);
    },

    enable(id: number, input: unknown): EndpointView {
      const i = parse(EnableInput, input ?? {});
      const row = must(id);
      if (row.disabledAt === null) return viewOf(row, secrets);
      canEnable(row);
      if (!i.replace) roleFree(row.role, id);
      tx(() => {
        unchanged(row);
        const t = bump(row);
        if (i.replace) switchOff(row.role, id);
        const set = { disabledAt: null, updatedAt: t, ...switchedOn(must(id).health, t) };
        db.orm.update(T).set(set).where(eq(T.id, id)).run();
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

    /**
     * "Probe again": fills an empty record, else returns what differs from the stored one. Its
     * outcome (ok or the failure reason) is stored as the last probe either way.
     */
    async probe(id: number, signal: AbortSignal): Promise<SaveResult> {
      const row = must(id);
      const key = readKey(secrets, row);
      if (key === 'unreadable') {
        throw new LlmError('invalid', 'the stored key cannot be decrypted: enter it again', [
          'key',
        ]);
      }
      const release = hold([row.role]);
      try {
        const r = await probe(
          { wire: row.wire ?? '', baseUrl: row.baseUrl, model: row.modelId, key },
          signal,
        );
        if (!r.ok && r.reason === 'aborted') throw cancelled();
        const apply = r.ok && !holdsRecord(row);
        tx(() => {
          unchanged(row);
          const t = bump(row);
          const columns = r.ok && apply ? record(r, t, key) : { recordMeta: probed(row, r, t) };
          db.orm
            .update(T)
            .set({ ...columns, updatedAt: t, ...(r.ok ? { workedAt: t } : {}) })
            .where(eq(T.id, id))
            .run();
        });
        const diff = r.ok && !apply ? difference(row, r) : null;
        return { endpoint: view(id), probe: probeView(r, key, apply, diff) };
      } finally {
        release();
      }
    },

    /**
     * The person's edit of the capability record or the prices (validated, stored as given, and
     * marked as set by hand). Prices the person sets are no longer incomplete.
     */
    editRecord(id: number, input: unknown): EndpointView {
      const i = parse(RecordInput, input);
      const row = must(id);
      expected(row, i.expectedUpdatedAt);
      const meta = metaOf(row) ?? NO_META;
      const caps = capabilitiesOf(row);
      const person = (k: 'contextLength' | 'maxOutputTokens') =>
        i.capabilities !== undefined && i.capabilities[k] !== caps[k] ? 'person' : meta.sources[k];
      const next: EndpointRecordMeta = {
        ...meta,
        sources: {
          contextLength: person('contextLength'),
          maxOutputTokens: person('maxOutputTokens'),
          prices:
            i.prices === undefined ? meta.sources.prices : i.prices === null ? null : 'person',
        },
        prices: i.prices === undefined ? meta.prices : { incomplete: false, note: null },
        editedByHand: {
          capabilities: i.capabilities !== undefined || meta.editedByHand.capabilities,
          prices: i.prices !== undefined || meta.editedByHand.prices,
        },
      };
      tx(() => {
        unchanged(row);
        db.orm
          .update(T)
          .set({
            ...(i.capabilities === undefined ? {} : { capabilities: i.capabilities }),
            ...(i.prices === undefined ? {} : priceColumns(i.prices)),
            recordMeta: next,
            updatedAt: bump(row),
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
      const key = new EndpointKey(i.key);
      const endpoint = {
        baseUrl: MESSAGES_BASE_URL,
        model: '',
        key,
        capabilities: UNKNOWN_CAPABILITIES,
      };
      const r = await adapter.listModels(endpoint, {
        signal,
        deadlineAt: Date.now() + MODEL_LIST_MS,
      });
      if (!r.ok) {
        if (r.failure.kind === 'auth') {
          throw new LlmError('refused', 'the key was refused', ['key']);
        }
        throw new LlmError('unavailable', `the model list could not be read (${r.failure.kind})`);
      }
      return r.value.map((m) => ({
        id: scrubText(m.id, key),
        displayName: scrubText(m.displayName ?? m.id, key),
      }));
    },

    /** The endpoint serving a role, or null (the search then runs on rules only). */
    forRole(role: LlmEndpointRole): ServedEndpoint | null {
      const row = serving(role);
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
      // Prices are served only when the meta parses and says they are complete.
      const meta = metaOf(row);
      const incomplete = meta === null || meta.prices.incomplete;
      const conn = connectionKey(row);
      const trial = trials.get(conn) ?? { startedAt: null };
      trials.set(conn, trial);
      const served: ServedEndpoint = {
        adapter: adapterFor(wire, deps.fetch),
        endpoint: { baseUrl: row.baseUrl, model: row.modelId, key, capabilities },
        role,
        prices: incomplete ? null : pricesOf(row),
        pricesIncomplete: incomplete,
        breaker: persistedBreaker({ db, endpointId: row.id, connection: row, trial, now, log }),
        capabilities,
        endpointId: row.id,
        model: row.modelId,
        wire,
      };
      cache.set(row.id, { stamp, served });
      return served;
    },

    /** Why `forRole` may be null though an endpoint is on for the role: its key does not decrypt. */
    keyUnreadable(role: LlmEndpointRole): boolean {
      const row = serving(role);
      return row !== undefined && readKey(secrets, row) === 'unreadable';
    },

    /** Logs an unexpected error of a route as a code and a type, never its message. */
    routeError(error: unknown): void {
      let code = 'none';
      for (let e: unknown = error; e instanceof Error; e = e.cause) {
        const c = (e as { code?: unknown }).code;
        if (typeof c === 'string' && /^[A-Z][A-Z0-9_]{0,40}$/.test(c)) {
          code = c;
          break;
        }
      }
      const type = error instanceof Error ? error.constructor.name : typeof error;
      log(`llm: route_error code=${code} type=${/^\w{1,40}$/.test(type) ? type : 'other'}`);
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
